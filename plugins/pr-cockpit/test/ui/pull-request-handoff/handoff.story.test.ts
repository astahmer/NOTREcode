import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Effect } from 'effect'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import { fixFindingPrompt } from '../../../src/ui/pull-request-actions/thread-handoff.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  StartPullRequestThread,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { PullRequestLinkedThreadsUnreadable } from '../../../src/ui/queries/list-pull-request-linked-threads.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { HandoffMessage } from '../../../src/ui/pull-request-handoff/handoff-message.ts'
import { fixAllFindingsPrompt, openFindingsOf } from '../../../src/ui/pull-request-handoff/handoff-messages.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const queueMerges = { threadId: ThreadId.make('t1'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') }
const thread = makeReviewThread()
const prompt = fixFindingPrompt(detail, {
  url: thread.comments[0]?.url ?? null,
  place: 'src/queue.ts, line 2',
  diffHunk: thread.diffHunk,
  comments: thread.comments,
  unread: false,
})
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
const subject = { _tag: 'Finding', subjectId: 'thread-1' } as const
const press = (subject: { readonly _tag: 'Finding'; readonly subjectId: string }) =>
  PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.Pressed({ subject }) })
const pressed = press(subject)

const storyWith = (threads: ReadonlyArray<typeof queueMerges> = [], activity: PullRequestActivity = makePullRequestActivity({ threads: [thread] })) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const loaded = settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: threads })
    loaded.send(PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
    return loaded
  })

describe('PullRequestDetailPanel handoff story', () => {
  it.effect('opens no chooser when the remark disappears during the read', () =>
    Effect.gen(function* () {
      const newest = { threadId: ThreadId.make('t2'), title: 'Rework the queue', linkedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z') }
      const s = yield* storyWith([queueMerges])
      s.send(pressed).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.send(PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity()) }))
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [newest, queueMerges] } }),
      )
      expect(s.model.handoff.chooser).toBeNull()
      expect(s.model.handoff.running).toBeNull()
      expect(s.model.handoff.problem).toBeNull()
      expect(s.current.emitted).toEqual([])
      s.expectNone()

      s.send(pressed).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
    }),
  )

  it.effect('does nothing when the remark disappears during the read after a choice', () =>
    Effect.gen(function* () {
      const newest = { threadId: ThreadId.make('t2'), title: 'Rework the queue', linkedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z') }
      const s = yield* storyWith([queueMerges])
      s.send(pressed).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [newest, queueMerges] } }),
      )
      s.send(PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.PickedThread({ threadId: 't2' }) })).expectExact(
        ReadPullRequestLinkedThreads.make({ pullRequest: target }),
      )
      expect(s.model.handoff.chooser).toBeNull()
      expect(s.model.handoff.running).toMatchObject({
        _tag: 'Reading',
        subject,
        pressed: { _tag: 'Chosen', threadId: 't2', title: 'Rework the queue' },
      })
      s.send(PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity()) }))
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [newest, queueMerges] } }),
      )
      expect(s.model.handoff.chooser).toBeNull()
      expect(s.model.handoff.running).toBeNull()
      expect(s.model.handoff.problem).toBeNull()
      expect(s.current.emitted).toEqual([])
      s.expectNone()
    }),
  )

  it.effect('ignores another remark press and Start thread while the read after a choice runs', () =>
    Effect.gen(function* () {
      const newest = { threadId: ThreadId.make('t2'), title: 'Rework the queue', linkedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z') }
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1' }), makePullRequestComment({ id: 'comment-2' })] })
      const s = yield* storyWith([queueMerges], activity)
      const first = { _tag: 'Finding', subjectId: 'comment-1' } as const
      const second = { _tag: 'Finding', subjectId: 'comment-2' } as const
      s.send(press(first)).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [newest, queueMerges] } }),
      )
      s.send(PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.PickedThread({ threadId: 't2' }) })).expectExact(
        ReadPullRequestLinkedThreads.make({ pullRequest: target }),
      )
      s.send(press(second))
        .send(PullRequestDetailPanelMessage.ClickedStartThread())
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      expect(s.model.handoff.running).toMatchObject({
        _tag: 'Reading',
        subject: first,
        pressed: { _tag: 'Chosen', threadId: 't2', title: 'Rework the queue' },
      })
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure: new PullRequestLinkedThreadsUnreadable({ message: 'away' }) }),
      )
      s.expectNone()
      expect(s.model.handoff.problem).toMatchObject({ subject: first, kind: { _tag: 'LinksUnread' } })
    }),
  )

  it.effect('uses the prompt and unread flag worked out when the new thread start was asked for', () =>
    Effect.gen(function* () {
      const unreadThread = makeReviewThread({ nextCommentsCursor: 'c1' })
      const unreadPrompt = fixFindingPrompt(detail, {
        url: unreadThread.comments[0]?.url ?? null,
        place: 'src/queue.ts, line 2',
        diffHunk: unreadThread.diffHunk,
        comments: unreadThread.comments,
        unread: true,
      })
      const s = yield* storyWith([], makePullRequestActivity({ threads: [unreadThread] }))
      s.send(pressed)
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt: unreadPrompt }))
      expect(s.model.handoff.running).toEqual({ _tag: 'Starting', subject, prompt: unreadPrompt, unread: true, cut: false })

      s.send(PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity()) }))
      s.resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: unreadPrompt, append: true, paragraph: true, thread: 't9' } }),
        )
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }))
      expect(s.model.review.handedOff).toEqual({ subject, threadTitle: '#7 Add the merge queue', unread: true, cut: false })
    }),
  )

  it.effect('ignores another handoff press and Start thread while a handoff runs', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(pressed).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      s.send(pressed).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
      expect(s.model.handoff.running?._tag).toBe('Reading')

      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      s.expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
      s.send(pressed)
        .send(PullRequestDetailPanelMessage.ClickedStartThread())
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
      expect(s.model.handoff.running).toEqual({ _tag: 'Starting', subject, prompt, unread: false, cut: false })

      s.resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't9' } }),
        )
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }))
    }),
  )

  it.effect('drops a Fix all remarks press when no open remark is left before the linked threads answer', () =>
    Effect.gen(function* () {
      const openActivity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const resolvedActivity = makePullRequestActivity({ threads: [makeReviewThread({ isResolved: true })] })
      const openSubject = { _tag: 'OpenRemarks' } as const
      const pressedOpen = PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.Pressed({ subject: openSubject }) })
      const newest = { ...queueMerges, threadId: ThreadId.make('t2'), title: 'Rework the queue', linkedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z') }
      for (const threads of [[], [queueMerges], [queueMerges, newest]]) {
        const s = yield* storyWith(threads, openActivity)
        s.send(pressedOpen).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        s.send(PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads } }))
        expect(s.model.handoff.running).toBeNull()
        expect(s.model.handoff.chooser).toBeNull()
        expect(s.model.handoff.problem).toEqual({
          subject: openSubject,
          kind: { _tag: 'NoOpenRemark' },
          message: 'No open remark is left on this pull request.',
        })
        expect(s.model.review.handedOff).toBeNull()
        s.expectNone()
      }
    }),
  )

  it.effect('works out the open remarks prompt from the screen when the linked threads answer arrives', () =>
    Effect.gen(function* () {
      const first = makeReviewThread({
        id: 'thread-1',
        path: 'src/queue.ts',
        comments: [makePullRequestComment({ id: 'thread-1-comment', body: 'Why open?' })],
      })
      const second = makeReviewThread({
        id: 'thread-2',
        path: 'src/drain.ts',
        comments: [makePullRequestComment({ id: 'thread-2-comment', body: 'Why drain?' })],
      })
      const both = makePullRequestActivity({ threads: [first, second] })
      const firstResolved = makePullRequestActivity({ threads: [{ ...first, isResolved: true }, second] })
      const open = openFindingsOf(firstResolved, initialReviewState)
      const prompt = fixAllFindingsPrompt(detail, open.findings, { missing: open.missing }).text
      const openSubject = { _tag: 'OpenRemarks' } as const
      const s = yield* storyWith([queueMerges], both)
      s.send(PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.Pressed({ subject: openSubject }) })).expectExact(
        ReadPullRequestLinkedThreads.make({ pullRequest: target }),
      )
      s.send(PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(firstResolved) }))
      s.resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }),
      ).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
        IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
      )
      expect(s.model.review.handedOff).toEqual({ subject: openSubject, threadTitle: 'Queue merges', unread: false, cut: false, remarks: 1 })
      expect(s.model.handoff.problem).toBeNull()
    }),
  )
})
