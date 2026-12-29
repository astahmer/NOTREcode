import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestActivity, makePullRequestDetail, makePullRequestTarget, makeReviewThread } from '../../support/pull-request-fixtures.ts'
import { fixFindingPrompt, THREAD_OPEN_PAGE_COMMAND } from '../../../src/ui/pull-request-actions/thread-handoff.ts'
import { HandoffMessage } from '../../../src/ui/pull-request-handoff/handoff-message.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  StartPullRequestThread,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request' })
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

const storyWith = (activity = makePullRequestActivity()) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const loaded = settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [] })
    loaded.send(PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
    return loaded
  })

const moveToOther = (s: Effect.Success<ReturnType<typeof storyWith>>) => {
  s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
  return settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), linkedThreads: [] })
}

describe('PullRequestDetailPanel thread start after a switch', () => {
  it.effect('opens a thread started from the former pull request after the panel moved, without moving the new pull request’s state', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.ClickedStartThread()).expectExact(StartPullRequestThread.make({ pullRequest: target }))
      const moved = moveToOther(s)
      const threadStartBefore = moved.model.threadStart
      const handoffBefore = moved.model.handoff

      const answered = moved.resolve(
        StartPullRequestThread,
        PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ pullRequest: target, output: startedThread }),
      )
      answered.emitted(IslandEvents.RunCommand({ command: THREAD_OPEN_PAGE_COMMAND, input: { threadId: 't9', title: '#7 Add the merge queue' } }))
      expect(answered.model.threadStart).toEqual(threadStartBefore)
      expect(answered.model.handoff).toEqual(handoffBefore)
      expect(answered.pending).toEqual([])
    }),
  )

  it.effect('opens a handoff thread started from the former pull request with its prompt, without moving the new pull request’s state', () =>
    Effect.gen(function* () {
      const s = yield* storyWith(makePullRequestActivity({ threads: [thread] }))
      s.send(
        PullRequestDetailPanelMessage.GotHandoffMessage({
          message: HandoffMessage.Pressed({ subject: { _tag: 'Finding', subjectId: 'thread-1' } }),
        }),
      )
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
      const moved = moveToOther(s)
      const threadStartBefore = moved.model.threadStart
      const handoffBefore = moved.model.handoff

      const answered = moved.resolve(
        StartPullRequestThread,
        PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ pullRequest: target, prompt, output: startedThread }),
      )
      answered.emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
        IslandEvents.RunCommand({ command: THREAD_OPEN_PAGE_COMMAND, input: { threadId: 't9', title: '#7 Add the merge queue' } }),
        IslandEvents.RunCommand({
          command: 'composer.type',
          input: { text: prompt, append: true, paragraph: true, thread: 't9' },
        }),
      )
      expect(answered.model.threadStart).toEqual(threadStartBefore)
      expect(answered.model.handoff).toEqual(handoffBefore)
      expect(answered.pending).toEqual([])
    }),
  )
})
