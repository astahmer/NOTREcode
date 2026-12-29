import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestFileViewedOutput } from '../../../src/contracts/pull-request-viewed-files-contract.ts'
import type { PullRequestFileViewedWrite, ViewedFileState } from '../../../src/domain/pull-request-viewed-files.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import {
  CheckPullRequestDetailAge,
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotViewedFilesMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { PullRequestFilesUnreadable } from '../../../src/ui/queries/get-pull-request-files.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { ReadPullRequestViewedFiles, WritePullRequestFileViewed } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA })
const pushedDetail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: pushedHead })

const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request', headSha: FIXTURE_HEAD_SHA })
const plainFiles = () => [
  makePullRequestFile({ path: 'src/a.ts', patch: null, additions: 0, deletions: 0 }),
  makePullRequestFile({ path: 'src/b.ts', patch: null, additions: 0, deletions: 0 }),
]

const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
const fetchedAt = DateTime.makeUnsafe(PAGE_RECEIVED_AT)
const focused = [HtmlCommand.Focus, { found: true }] as const

const WriteArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  path: Schema.NonEmptyString,
  viewed: Schema.Boolean,
  expectedHeadSha: Schema.NonEmptyString,
  writeId: Schema.Int,
})

const ViewedReadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  readSeq: Schema.Int,
  afterWrite: Schema.Int,
})

type WriteArgs = typeof WriteArgs.Type

const filesStory = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})
    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
    s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
    s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
    const files = [makePullRequestFile({ path: 'src/a.ts' }), makePullRequestFile({ path: 'src/b.ts' })]
    s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: { _tag: 'Found', files: { headSha: FIXTURE_HEAD_SHA, files, truncated: false }, fetchedAt },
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
            viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, truncated: false },
            fetchedAt,
          },
        }),
      ),
    )
    return s
  })

type StoryScene = Effect.Success<ReturnType<typeof filesStory>>

const writeArgsOf = (s: StoryScene, path: string): WriteArgs => {
  const entry = s.current.pending.find(each => {
    if (each.command.name !== 'pr-cockpit/WritePullRequestFileViewed') {
      return false
    }
    return Schema.decodeUnknownSync(WriteArgs)(each.command.args).path === path
  })
  if (entry === undefined) {
    throw new Error(`expected a pending write for ${path}`)
  }
  return Schema.decodeUnknownSync(WriteArgs)(entry.command.args)
}

const pressToggle = (s: StoryScene, path: string) => {
  s.send(gotViewedFilesMessage(ViewedFilesMessage.ClickedToggle({ path })))
  s.resolve(...focused)
  return writeArgsOf(s, path)
}

const settleWrite = (s: StoryScene, path: string, output: PullRequestFileViewedOutput, args = writeArgsOf(s, path)) => {
  const write: PullRequestFileViewedWrite = { path: args.path, viewed: args.viewed, expectedHeadSha: args.expectedHeadSha }
  return s.resolve(
    WritePullRequestFileViewed.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.SucceededWriteFile({
        pullRequest: args.pullRequest,
        write,
        writeId: args.writeId,
        output,
      }),
    ),
  )
}

const markToggle = (s: StoryScene, path: string, output: PullRequestFileViewedOutput) => {
  pressToggle(s, path)
  settleWrite(s, path, output)
}

const pendingReadArgsOf = (s: StoryScene) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    throw new Error('expected a pending viewed-files read')
  }
  return Schema.decodeUnknownSync(ViewedReadArgs)(entry.command.args)
}

type ReadArgs = Schema.Schema.Type<typeof ViewedReadArgs>

const loadedReadMessage = (args: ReadArgs, states: Readonly<Record<string, ViewedFileState>>, headSha: string) =>
  gotViewedFilesMessage(
    ViewedFilesMessage.LoadedViewedFiles({
      pullRequest: args.pullRequest,
      readSeq: args.readSeq,
      afterWrite: args.afterWrite,
      output: { _tag: 'Found', viewedFiles: { headSha, states, truncated: false }, fetchedAt },
    }),
  )

const answerRead = (s: StoryScene, args: ReadArgs, states: Readonly<Record<string, ViewedFileState>>, headSha: string) =>
  s.resolve(ReadPullRequestViewedFiles.make(args), loadedReadMessage(args, states, headSha))

const answerPendingRead = (s: StoryScene, states: Readonly<Record<string, ViewedFileState>>, headSha: string) =>
  answerRead(s, pendingReadArgsOf(s), states, headSha)

const loadNewCommits = (s: StoryScene): void => {
  s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedLoadNewCommits() }))
  s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
  settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: makePullRequestActivity({ headSha: pushedHead }) })
  s.resolve(
    ReadPullRequestFiles,
    PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
      output: { _tag: 'Found', files: { headSha: pushedHead, files: plainFiles(), truncated: false }, fetchedAt },
    }),
  )
}

const refreshDuringWrite = (s: StoryScene): void => {
  s.send(PullRequestDetailPanelMessage.ClickedRefresh())
  s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
  settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
  s.resolve(
    ReadPullRequestFiles,
    PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
      output: { _tag: 'Found', files: { headSha: FIXTURE_HEAD_SHA, files: plainFiles(), truncated: false }, fetchedAt },
    }),
  )
}

const refreshToPushedHead = (s: StoryScene): void => {
  s.send(PullRequestDetailPanelMessage.ClickedRefresh())
  s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
  settleDetailReads(s, {
    detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
    activity: makePullRequestActivity({ headSha: pushedHead }),
  })
  s.resolve(
    ReadPullRequestFiles,
    PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
      output: { _tag: 'Found', files: { headSha: pushedHead, files: plainFiles(), truncated: false }, fetchedAt },
    }),
  )
}

const hasPendingRead = (s: StoryScene) => s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')

describe('Pull request panel: viewed files story', () => {
  it.effect('leaves the review being written alone for Done, while HeadMoved takes the newest and held head and leaves Done quick approval alone', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.TypedText({ field: { _tag: 'Summary' }, text: 'Half written.' }) }))
      const beforeReview = s.model.review
      const beforeNewest = s.model.newestHead
      const beforeHeld = s.model.heldHead
      const beforeDetail = s.model.detail

      markToggle(s, 'src/a.ts', { _tag: 'Done' })
      expect(s.model.review).toEqual(beforeReview)
      expect(s.model.newestHead).toEqual(beforeNewest)
      expect(s.model.heldHead).toBe(beforeHeld)
      expect(s.model.detail).toEqual(beforeDetail)

      markToggle(s, 'src/b.ts', { _tag: 'HeadMoved', headSha: pushedHead })
      expect(s.model.heldHead).toBe(pushedHead)
      expect(s.model.newestHead?.sha).toBe(pushedHead)
      expect(s.model.detail).toEqual(beforeDetail)

      const quick = yield* filesStory()
      expect(quick.model.review.approvalArmedOn).toBeNull()
      markToggle(quick, 'src/a.ts', { _tag: 'Done' })
      expect(quick.model.review.approvalArmedOn).toBeNull()

      quick.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
      expect(quick.model.review.approvalArmedOn).toBe(FIXTURE_HEAD_SHA)
      markToggle(quick, 'src/b.ts', { _tag: 'Done' })
      expect(quick.model.review.approvalArmedOn).toBe(FIXTURE_HEAD_SHA)
    }),
  )

  it.effect('settles an armed quick approval when HeadMoved takes a new head', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
      expect(s.model.review.approvalArmedOn).toBe(FIXTURE_HEAD_SHA)
      markToggle(s, 'src/a.ts', { _tag: 'HeadMoved', headSha: pushedHead })
      expect(s.model.review.approvalArmedOn).toBeNull()
      expect(s.model.review.approvalConfirmable).toBe(false)
      expect(s.model.heldHead).toBe(pushedHead)
    }),
  )

  it.effect('forgets marks and messages when another pull request opens and drops the late answer of its write', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      s.send(gotViewedFilesMessage(ViewedFilesMessage.ClickedToggle({ path: 'src/a.ts' })))
      s.resolve(...focused)
      const oldWrite = writeArgsOf(s, 'src/a.ts')

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.target).toEqual(otherTarget)
      expect(s.model.viewedFiles.writes).toEqual({})
      expect(s.model.viewedFiles.read).toEqual({ _tag: 'Reading', previous: null })
      expect(s.model.viewedFiles.foldsSeeded).toBe(false)

      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), activity })
      const otherFiles = [makePullRequestFile({ path: 'src/other.ts' })]
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: { _tag: 'Found', files: { headSha: FIXTURE_HEAD_SHA, files: otherFiles, truncated: false }, fetchedAt },
        }),
      )
      const sources = toneSourcesOf(otherFiles)
      if (sources.length > 0) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
      }
      const otherRead = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
      if (otherRead === undefined) {
        throw new Error('expected a pending read for the other pull request')
      }
      const otherArgs = yield* Schema.decodeUnknownEffect(ViewedReadArgs)(otherRead.command.args)
      expect(otherArgs).toEqual({ pullRequest: otherTarget, readSeq: 2, afterWrite: 1 })
      s.resolve(
        ReadPullRequestViewedFiles.make(otherArgs),
        gotViewedFilesMessage(
          ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: otherTarget,
            readSeq: otherArgs.readSeq,
            afterWrite: otherArgs.afterWrite,
            output: {
              _tag: 'Found',
              viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: { 'src/other.ts': 'viewed' }, truncated: false },
              fetchedAt,
            },
          }),
        ),
      )

      settleWrite(s, 'src/a.ts', { _tag: 'Done' }, oldWrite)
      expect(s.model.viewedFiles.read).toEqual({
        _tag: 'Found',
        answer: { headSha: FIXTURE_HEAD_SHA, states: { 'src/other.ts': 'viewed' }, truncated: false },
      })
      expect(s.model.viewedFiles.writes).toEqual({})
    }),
  )

  it.effect('does not read the marks on its own on a detail timer or when the window is focused', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      s.send(PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }),
      )
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')).toBe(false)

      s.send(PullRequestDetailPanelMessage.FocusedWindow())
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/CheckPullRequestDetailAge')).toBe(true)
      s.resolve(CheckPullRequestDetailAge, PullRequestDetailPanelMessage.CompletedCheckPullRequestDetailAge({ stale: false }))
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')).toBe(false)
    }),
  )

  it.effect('applies Done for head A only to head A marks and reads again, whether marks of head B arrive before or after it', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      const write = pressToggle(s, 'src/a.ts')
      refreshToPushedHead(s)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 1 })
      answerPendingRead(s, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, pushedHead)
      settleWrite(s, 'src/a.ts', { _tag: 'Done' }, write)
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Reading',
        previous: { headSha: pushedHead, states: { 'src/a.ts': 'unviewed' } },
      })
      expect(s.model.fileFolds['src/a.ts']).toBeUndefined()
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 2 })
      answerPendingRead(s, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, pushedHead)
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: pushedHead, states: { 'src/a.ts': 'unviewed' } },
      })

      const reverse = yield* filesStory()
      const reverseWrite = pressToggle(reverse, 'src/a.ts')
      loadNewCommits(reverse)
      expect(hasPendingRead(reverse)).toBe(false)
      expect(reverse.model.viewedFiles.rereadWanted).toBe(true)
      settleWrite(reverse, 'src/a.ts', { _tag: 'Done' }, reverseWrite)
      expect(reverse.model.fileFolds['src/a.ts']).toBeUndefined()
      expect(pendingReadArgsOf(reverse)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })
      answerPendingRead(reverse, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, pushedHead)
      expect(reverse.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: pushedHead, states: { 'src/a.ts': 'unviewed' } },
      })
    }),
  )

  it.effect('waits for a pending write before reading the marks of the new head after loading commits', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      const write = pressToggle(s, 'src/a.ts')
      loadNewCommits(s)
      expect(hasPendingRead(s)).toBe(false)
      expect(s.model.viewedFiles.rereadWanted).toBe(true)
      settleWrite(s, 'src/a.ts', { _tag: 'Done' }, write)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })
      answerPendingRead(s, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, pushedHead)
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: pushedHead, states: { 'src/a.ts': 'unviewed' } },
      })
    }),
  )

  it.effect('reads the new head again after a write settles during a loading read, and drops the answer that left before', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      const write = pressToggle(s, 'src/a.ts')
      refreshDuringWrite(s)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 1 })
      loadNewCommits(s)
      const dropped = pendingReadArgsOf(s)
      expect(dropped).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 1 })
      settleWrite(s, 'src/a.ts', { _tag: 'Done' }, write)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 2 })
      s.send(loadedReadMessage(dropped, { 'src/a.ts': 'viewed' }, pushedHead))
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Reading',
        previous: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'unviewed' } },
      })
      answerPendingRead(s, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, pushedHead)
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: pushedHead, states: { 'src/a.ts': 'unviewed' } },
      })
    }),
  )

  it.effect('reads once more after a Refresh during a write settles, in either answer order, keeping the marks usable meanwhile', () =>
    Effect.gen(function* () {
      const late = yield* filesStory()
      const lateWrite = pressToggle(late, 'src/a.ts')
      refreshDuringWrite(late)
      const stale = pendingReadArgsOf(late)
      expect(stale).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 1 })
      settleWrite(late, 'src/a.ts', { _tag: 'Done' }, lateWrite)
      expect(pendingReadArgsOf(late)).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 2 })
      expect(late.model.viewedFiles.read).toMatchObject({
        _tag: 'Reading',
        previous: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed' } },
      })
      late.send(loadedReadMessage(stale, { 'src/a.ts': 'unviewed', 'src/b.ts': 'viewed' }, FIXTURE_HEAD_SHA))
      expect(late.model.viewedFiles.read).toMatchObject({
        _tag: 'Reading',
        previous: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed' } },
      })
      answerPendingRead(late, { 'src/a.ts': 'viewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
      expect(late.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed' } },
      })

      const early = yield* filesStory()
      const earlyWrite = pressToggle(early, 'src/a.ts')
      refreshDuringWrite(early)
      answerPendingRead(early, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
      settleWrite(early, 'src/a.ts', { _tag: 'Done' }, earlyWrite)
      expect(early.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')).toBe(false)
      expect(early.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed' } },
      })
    }),
  )

  it.effect('starts one new read when two writes wait at once, not one for each write', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      const first = pressToggle(s, 'src/a.ts')
      const second = pressToggle(s, 'src/b.ts')
      refreshDuringWrite(s)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })
      settleWrite(s, 'src/a.ts', { _tag: 'Done' }, first)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })
      settleWrite(s, 'src/b.ts', { _tag: 'Done' }, second)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 4 })
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')).toHaveLength(1)
      answerPendingRead(s, { 'src/a.ts': 'viewed', 'src/b.ts': 'viewed' }, FIXTURE_HEAD_SHA)
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed', 'src/b.ts': 'viewed' } },
      })
    }),
  )

  it.effect('starts no pending read while all changes is left, and reads again when it is shown again', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      const write = pressToggle(s, 'src/a.ts')
      refreshDuringWrite(s)
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 1 })
      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' }))
      settleWrite(s, 'src/a.ts', { _tag: 'Done' }, write)
      expect(s.model.viewedFiles.rereadWanted).toBe(true)
      expect(
        s.current.pending.filter(
          entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles' && Schema.decodeUnknownSync(ViewedReadArgs)(entry.command.args).readSeq > 2,
        ),
      ).toHaveLength(0)

      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 2 })
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: { _tag: 'Found', files: { headSha: FIXTURE_HEAD_SHA, files: plainFiles(), truncated: false }, fetchedAt },
        }),
      )
      answerPendingRead(s, { 'src/a.ts': 'viewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed' } },
      })
    }),
  )

  it.effect('reads the marks after Load new commits when the first files read only failed and no detail answer brings the head', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
      answerPendingRead(s, { 'src/a.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'no diff' }) }),
      )
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedLoadNewCommits() }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        activity: makePullRequestActivity({ headSha: pushedHead }),
      })
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: { _tag: 'Found', files: { headSha: pushedHead, files: plainFiles(), truncated: false }, fetchedAt },
        }),
      )
      expect(pendingReadArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 0 })
      answerPendingRead(s, { 'src/a.ts': 'viewed' }, pushedHead)
      expect(s.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: pushedHead, states: { 'src/a.ts': 'viewed' } },
      })
    }),
  )

  it.effect('changes afterWrite on the read after every settled write outcome and keeps it on reads with no write between', () =>
    Effect.gen(function* () {
      for (const outcome of ['Done', 'Unconfirmed', 'Failed', 'HeadMoved'] as const) {
        const s = yield* filesStory()
        const write = pressToggle(s, 'src/a.ts')
        refreshDuringWrite(s)
        const during = pendingReadArgsOf(s)
        expect(during.afterWrite).toBe(1)
        if (outcome === 'Done') {
          settleWrite(s, 'src/a.ts', { _tag: 'Done' }, write)
        } else if (outcome === 'Unconfirmed') {
          settleWrite(s, 'src/a.ts', { _tag: 'Unconfirmed', message: 'GitHub did not answer within 30 seconds.' }, write)
        } else if (outcome === 'Failed') {
          settleWrite(s, 'src/a.ts', { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' }, write)
        } else {
          settleWrite(s, 'src/a.ts', { _tag: 'HeadMoved', headSha: pushedHead }, write)
        }
        const after = pendingReadArgsOf(s)
        expect(after.afterWrite).toBe(2)
        expect(after.afterWrite).not.toBe(during.afterWrite)
        answerPendingRead(s, { 'src/a.ts': 'viewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
      }

      const quiet = yield* filesStory()
      refreshDuringWrite(quiet)
      expect(pendingReadArgsOf(quiet).afterWrite).toBe(0)
      answerPendingRead(quiet, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
    }),
  )

  it.effect('keeps a mark and an unmark when the answer of a read that left during the slow write arrives late', () =>
    Effect.gen(function* () {
      const marked = yield* filesStory()
      const markWrite = pressToggle(marked, 'src/a.ts')
      refreshDuringWrite(marked)
      const markDuring = pendingReadArgsOf(marked)
      expect(markDuring.afterWrite).toBe(1)
      settleWrite(marked, 'src/a.ts', { _tag: 'Done' }, markWrite)
      const markAfter = pendingReadArgsOf(marked)
      expect(markAfter.afterWrite).toBe(2)
      marked.send(loadedReadMessage(markDuring, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA))
      expect(marked.model.viewedFiles.read).toMatchObject({
        _tag: 'Reading',
        previous: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed' } },
      })
      answerPendingRead(marked, { 'src/a.ts': 'viewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
      expect(marked.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'viewed' } },
      })

      const unmarked = yield* filesStory()
      const mark = pressToggle(unmarked, 'src/a.ts')
      settleWrite(unmarked, 'src/a.ts', { _tag: 'Done' }, mark)
      const unmarkWrite = pressToggle(unmarked, 'src/a.ts')
      expect(unmarkWrite.viewed).toBe(false)
      refreshDuringWrite(unmarked)
      const unmarkDuring = pendingReadArgsOf(unmarked)
      expect(unmarkDuring.afterWrite).toBe(3)
      settleWrite(unmarked, 'src/a.ts', { _tag: 'Done' }, unmarkWrite)
      const unmarkAfter = pendingReadArgsOf(unmarked)
      expect(unmarkAfter.afterWrite).toBe(4)
      unmarked.send(loadedReadMessage(unmarkDuring, { 'src/a.ts': 'viewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA))
      expect(unmarked.model.viewedFiles.read).toMatchObject({
        _tag: 'Reading',
        previous: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'unviewed' } },
      })
      answerPendingRead(unmarked, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' }, FIXTURE_HEAD_SHA)
      expect(unmarked.model.viewedFiles.read).toMatchObject({
        _tag: 'Found',
        answer: { headSha: FIXTURE_HEAD_SHA, states: { 'src/a.ts': 'unviewed' } },
      })
    }),
  )
})
