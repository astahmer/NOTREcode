import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestCommit, PullRequestCommitFiles } from '../../../src/domain/pull-request-commits.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import type { ReviewAnchor } from '../../../src/domain/pull-request-review.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import type { PatchLine } from '../../../src/domain/unified-patch.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestFiles,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  StartPullRequestThread,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { ChosenLinesMessage } from '../../../src/ui/pull-request-handoff/chosen-lines-message.ts'
import { chosenLinesSubjectOf } from '../../../src/ui/pull-request-handoff/chosen-lines-state.ts'
import { HandoffMessage } from '../../../src/ui/pull-request-handoff/handoff-message.ts'
import { chosenLinesContext } from '../../../src/ui/pull-request-handoff/handoff-messages.ts'
import { chosenThreadGoneMessageOf } from '../../../src/ui/pull-request-handoff/handoff-state.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)

const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA })
const sha1 = '1111111111111111111111111111111111111111'
const sha2 = '2222222222222222222222222222222222222222'
const queueMerges: LinkedThread = { threadId: ThreadId.make('t1'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') }
const newestThread: LinkedThread = {
  threadId: ThreadId.make('t2'),
  title: 'Rework the queue',
  linkedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z'),
}
const startedThread = {
  _tag: 'Started',
  threadId: ThreadId.make('t9'),
  title: '#7 Add the merge queue',
  project: '/work/grace-octo-repo',
  vcs: 'git',
  base: 'origin/merge-queue',
  workspacePath: '/work/grace-octo-repo-threads/thread-t9',
  linkFailure: null,
} as const
const commit1 = makePullRequestCommit({ sha: sha1, message: 'First commit', author: 'ada' })
const commit2 = makePullRequestCommit({ sha: sha2, message: 'Second commit', author: 'grace' })

const commitHead = makePullRequestCommit({ sha: FIXTURE_HEAD_SHA, message: 'Newest change', author: 'grace' })
const commits: ReadonlyArray<PullRequestCommit> = [commit1, commit2, commitHead]
const gotCommits = (message: CommitsMessage) => PullRequestDetailPanelMessage.GotCommitsMessage({ message })

const filesMessage = (files: ReadonlyArray<PullRequestFile>, headSha: string | null = FIXTURE_HEAD_SHA) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
    output: { _tag: 'Found', files: { headSha, files, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
  })
const threadHandoff = (thread: { readonly threadId: string; readonly title: string }, text: string) =>
  [
    IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: thread.threadId } }),
    IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: thread.threadId, title: thread.title } }),
    IslandEvents.RunCommand({ command: 'composer.type', input: { text, append: true, paragraph: true, thread: thread.threadId } }),
  ] as const
const press = (subject: Extract<ReturnType<typeof chosenLinesSubjectOf>, { readonly _tag: 'Lines' }>) =>
  PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.Pressed({ subject }) })
const linesOf = (file: PullRequestFile): ReadonlyArray<PatchLine> => parseUnifiedPatch(file.patch ?? '')[0]?.lines ?? []
const addedAnchor: ReviewAnchor = { path: 'src/queue.ts', start: null, end: { side: 'new', line: 2 } }

const addedSubject = (wholePullRequest = true, newSide = FIXTURE_HEAD_SHA, oldSide: string | null = null) => {
  const line = linesOf(makePullRequestFile())[2]
  if (line === undefined) {
    throw new Error('fixture line missing')
  }
  const shownDiff = wholePullRequest ? ({ _tag: 'AllChanges', headSha: newSide } as const) : ({ _tag: 'OneCommit', sha: newSide, parentSha: oldSide } as const)
  const subject = chosenLinesSubjectOf(shownDiff, addedAnchor, [line])
  if (subject === null) {
    throw new Error('fixture subject missing')
  }
  return subject
}

const ViewedReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })

const baseFilesStory = (
  options: {
    readonly detail?: PullRequestDetail
    readonly activity?: PullRequestActivity
    readonly linkedThreads?: ReadonlyArray<LinkedThread>
    readonly files?: ReadonlyArray<PullRequestFile>
  } = {},
) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const shown = options.detail ?? detail
    const activity = options.activity ?? makePullRequestActivity({ headSha: shown.headSha })
    settleDetailReads(s, {
      detail: makeFoundDetailPage(shown),
      activity,
      linkedThreads: options.linkedThreads ?? [],
    })
    s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
    s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
    s.resolve(ReadPullRequestFiles, filesMessage(options.files ?? [makePullRequestFile()]))
    if (s.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
    }
    return s
  })

type StoryScene = Effect.Success<ReturnType<typeof baseFilesStory>>

const settleViewedRead = (s: StoryScene, headSha = FIXTURE_HEAD_SHA): StoryScene => {
  const entry = s.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    return s
  }
  const args = Schema.decodeUnknownSync(ViewedReadArgs)(entry.command.args)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    PullRequestDetailPanelMessage.GotViewedFilesMessage({
      message: ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    }),
  )
}

const filesStory = (options: Parameters<typeof baseFilesStory>[0] = {}) => Effect.map(baseFilesStory(options), settleViewedRead)

describe('Pull request panel: chosen lines story', () => {
  it.effect('starts a thread when none is linked and types the chosen lines context into its message box exactly, sending nothing', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      const subject = addedSubject()
      const prompt = chosenLinesContext(detail, subject).text
      s.send(press(subject)).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      expect(s.model.handoff.running?._tag).toBe('Reading')
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } })).expectExact(
        StartPullRequestThread.make({ pullRequest: target, prompt }),
      )
      s.resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .emitted(...threadHandoff({ threadId: 't9', title: '#7 Add the merge queue' }, prompt))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      expect(s.model.review.handedOff).toEqual({ subject, threadTitle: '#7 Add the merge queue', unread: false, cut: false })
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
    }),
  )

  it.effect('adds the chosen lines to the one linked thread with the exact composer.type command, without starting a thread', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({ linkedThreads: [queueMerges] })
      const subject = addedSubject()
      const prompt = chosenLinesContext(detail, subject).text
      s.send(press(subject)).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }),
      ).emitted(...threadHandoff(queueMerges, prompt))
      expect(s.model.review.handedOff).toEqual({ subject, threadTitle: 'Queue merges', unread: false, cut: false })
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/StartPullRequestThread')).toBe(false)
    }),
  )

  it.effect('opens the chooser for several linked threads, newest first, and adds the lines to the thread picked once the read confirms it', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({ linkedThreads: [queueMerges] })
      const subject = addedSubject()
      const prompt = chosenLinesContext(detail, subject).text
      s.send(press(subject))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(
          ReadPullRequestLinkedThreads,
          PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges, newestThread] } }),
        )
      expect(s.model.handoff.chooser?.threads.map(thread => thread.threadId)).toEqual(['t2', 't1'])
      expect(s.current.emitted).toEqual([])
      s.send(PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.PickedThread({ threadId: 't1' }) })).expectExact(
        ReadPullRequestLinkedThreads.make({ pullRequest: target }),
      )
      expect(s.model.handoff.chooser).toBeNull()
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges, newestThread] } }),
      ).emitted(...threadHandoff(queueMerges, prompt))
      expect(s.model.review.handedOff).toEqual({ subject, threadTitle: 'Queue merges', unread: false, cut: false })
    }),
  )

  it.effect('adds nothing when the linked thread is gone by the fresh answer, and says so', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({ linkedThreads: [queueMerges] })
      const subject = addedSubject()
      s.send(press(subject)).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      expect(s.model.handoff.problem).toEqual({
        subject,
        kind: { _tag: 'NoThreadLinked' },
        message: 'No thread is linked to this pull request any more. Press again to start one.',
      })
      expect(s.model.review.handedOff).toBeNull()
      expect(s.current.emitted).toEqual([])
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/StartPullRequestThread')).toBe(false)

      const chosen = yield* filesStory({ linkedThreads: [queueMerges, newestThread] })
      const otherSubject = addedSubject()
      chosen
        .send(press(otherSubject))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(
          ReadPullRequestLinkedThreads,
          PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges, newestThread] } }),
        )
      chosen
        .send(PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.PickedThread({ threadId: 't1' }) }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      chosen.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [newestThread] } }))
      expect(chosen.model.handoff.problem).toEqual({
        subject: otherSubject,
        kind: { _tag: 'ChosenGone', threadId: 't1' },
        message: chosenThreadGoneMessageOf('Queue merges'),
      })
      expect(chosen.current.emitted).toEqual([])
    }),
  )

  it.effect('keeps the lines and commit of the press when the files are read again and another commit is chosen while the linked threads are read', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({ linkedThreads: [queueMerges] })
      const subject = addedSubject()
      const prompt = chosenLinesContext(detail, subject).text
      s.send(press(subject)).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))

      const changed = makePullRequestFile({ patch: '@@ -1,2 +1,2 @@\n const size = 2\n-const open = false\n+const open = false' })
      s.send(filesMessage([changed]))
      if (s.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      s.send(gotCommits(CommitsMessage.OpenedChooser()))
      s.resolve(
        ReadPullRequestCommits,
        gotCommits(
          CommitsMessage.LoadedCommits({
            pullRequest: target,
            output: { _tag: 'Found', commits: { headSha: FIXTURE_HEAD_SHA, commits, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
          }),
        ),
      )
      s.send(gotCommits(CommitsMessage.PickedCommit({ sha: sha2 })))
      const commitFiles: PullRequestCommitFiles = {
        sha: sha2,
        parentSha: sha1,
        isMerge: false,
        files: [makePullRequestFile({ path: 'NOTES', patch: '@@ -1 +1 @@\n-const a = 1\n+const a = 2' })],
        truncated: false,
      }
      s.resolve(
        ReadPullRequestCommitFiles,
        gotCommits(
          CommitsMessage.LoadedCommitFiles({
            pullRequest: target,
            sha: sha2,
            output: { _tag: 'Found', commitFiles, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
          }),
        ),
      )
      expect(s.model.commits.chosen).toMatchObject({ _tag: 'Found', files: { sha: sha2 } })

      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }),
      ).emitted(...threadHandoff(queueMerges, prompt))
      expect(s.model.review.handedOff?.subject).toEqual(subject)
    }),
  )

  it.effect('leaves the typed comment in its field while adding the chosen lines to a thread', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({ linkedThreads: [queueMerges] })
      const field = { _tag: 'Line' as const, anchor: addedAnchor, quote: '' }
      s.send(reviewing(ReviewMessage.TypedText({ field, text: 'Why open by default?' })))
      const typed = [{ field, text: 'Why open by default?' }]
      expect(s.model.review.drafts.texts).toEqual(typed)
      const subject = addedSubject()
      const prompt = chosenLinesContext(detail, subject).text
      s.send(press(subject)).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }),
      ).emitted(...threadHandoff(queueMerges, prompt))
      expect(s.model.review.drafts.texts).toEqual(typed)
      expect(s.model.review.drafts.comments).toEqual([])
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
    }),
  )

  it.effect('forgets the chosen lines when another pull request opens', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({
        activity: makePullRequestActivity({ permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false } }),
      })
      s.send(
        PullRequestDetailPanelMessage.GotChosenLinesMessage({
          message: ChosenLinesMessage.PickedLine({ path: 'src/queue.ts', ref: { side: 'new', line: 2 }, shift: false }),
        }),
      )
      if (s.pending.some(entry => entry.command.name === 'HtmlCommand.focus')) {
        s.resolve(HtmlCommand.Focus, { found: true })
      }
      expect(s.model.chosenLines.selection?.anchor).toEqual(addedAnchor)
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.chosenLines.selection).toBeNull()
      expect(s.model.target).toEqual(otherTarget)
      const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request', headSha: FIXTURE_HEAD_SHA })
      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), activity: makePullRequestActivity(), linkedThreads: [] })
      s.resolve(ReadPullRequestFiles, filesMessage([makePullRequestFile({ path: 'src/other.ts' })]))
      if (s.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewedRead(s)
    }),
  )

  it.effect('offers no choose action when the head commit of the shown diff is unknown', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
      const activity = makePullRequestActivity({
        permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false },
      })
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
      s.resolve(ReadPullRequestFiles, filesMessage([makePullRequestFile()], null))
      if (s.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewedRead(s)
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity, linkedThreads: [] })
      expect(s.model.files).toMatchObject({ _tag: 'Success', value: { _tag: 'Found', files: { headSha: null } } })
      expect(s.model.commits.chosen).toEqual({ _tag: 'AllChanges' })
      expect(chosenLinesSubjectOf({ _tag: 'AllChanges', headSha: null }, addedAnchor, linesOf(makePullRequestFile()).slice(2))).toBeNull()
      s.send(
        PullRequestDetailPanelMessage.GotChosenLinesMessage({
          message: ChosenLinesMessage.PickedLine({ path: 'src/queue.ts', ref: { side: 'new', line: 2 }, shift: false }),
        }),
      )
      expect(s.model.chosenLines.selection).toBeNull()
    }),
  )
})
