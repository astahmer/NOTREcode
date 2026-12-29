import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { ThreadPullRequestLink } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makePullRequestSnapshot, makeThreadPullRequestLink } from '../../support/thread-link-fixtures.ts'
import type { PullRequestSnapshotOverrides } from '../../support/thread-link-fixtures.ts'
import { makeListedThreadPage } from '../../support/ui/thread-pull-requests-pages.ts'
import {
  ReadFailingChecks,
  ReadThreadPanelParams,
  ReadThreadPullRequests,
  RunThreadPullRequestAction,
  ThreadPullRequestsPanel,
} from '../../../src/ui/thread-pull-requests/thread-pull-requests-panel.ts'
import { ThreadPullRequestsPanelMessage } from '../../../src/ui/thread-pull-requests/thread-pull-requests-panel-message.ts'

const threadId = ThreadId.make('thread-1')
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const keyOf = (number: number) => `github.com/octo-org/octo-repo#${number}`
const linkOf = (number: number, overrides: PullRequestSnapshotOverrides = {}): ThreadPullRequestLink =>
  makeThreadPullRequestLink({ number, snapshot: makePullRequestSnapshot({ title: `Change ${number}`, ...overrides }) })

const linksRead = (links: ReadonlyArray<ThreadPullRequestLink>) =>
  ThreadPullRequestsPanelMessage.SucceededReadThreadPullRequests({ page: makeListedThreadPage(links) })

const storyWith = (links: ReadonlyArray<ThreadPullRequestLink>) =>
  Effect.gen(function* () {
    const s = yield* Story.make(ThreadPullRequestsPanel, {})

    s.resolve(ReadThreadPanelParams, ThreadPullRequestsPanelMessage.CompletedReadThreadPanelParams({ params: { threadId } })).resolve(
      ReadThreadPullRequests,
      linksRead(links),
    )
    return s
  })

describe('ThreadPullRequestsPanel actions story', () => {
  it.effect('opens one merge dialog at a time, and another row’s answer leaves it open', () =>
    Effect.gen(function* () {
      const s = yield* storyWith([linkOf(1, { isDraft: true }), linkOf(2), linkOf(3, { updatedAt: '2026-12-13T09:00:00Z' })])
      s.send(ThreadPullRequestsPanelMessage.ClickedReadyForReview({ pullRequest: makePullRequestTarget(1) })).expectExact(
        RunThreadPullRequestAction.make({ threadId, key: keyOf(1), pullRequest: makePullRequestTarget(1), action: PullRequestAction.cases.ready.make({}) }),
      )
      s.send(ThreadPullRequestsPanelMessage.ClickedMerge({ pullRequest: makePullRequestTarget(2) }))
      expect(s.model.mergeDialog).toMatchObject({ pullRequest: makePullRequestTarget(2), headSha: head, method: 'squash' })
      s.send(ThreadPullRequestsPanelMessage.ClickedMerge({ pullRequest: makePullRequestTarget(3) }))
      expect(s.model.mergeDialog?.pullRequest).toEqual(makePullRequestTarget(2))

      s.resolve(RunThreadPullRequestAction, ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({ key: keyOf(1), output: { _tag: 'Done' } }))
      expect(s.model.mergeDialog?.pullRequest).toEqual(makePullRequestTarget(2))
      expect(s.model.actions[keyOf(1)]?.outcome).toEqual({ _tag: 'MarkedReady' })
      s.expectExact(ReadThreadPullRequests.make({ threadId })).resolve(ReadThreadPullRequests, linksRead([linkOf(1), linkOf(2), linkOf(3)]))
    }),
  )

  it.effect('reads the links again after an action, whatever it answered', () =>
    Effect.gen(function* () {
      const s = yield* storyWith([linkOf(1, { isDraft: true })])
      const ready = RunThreadPullRequestAction.make({
        threadId,
        key: keyOf(1),
        pullRequest: makePullRequestTarget(1),
        action: PullRequestAction.cases.ready.make({}),
      })
      s.send(ThreadPullRequestsPanelMessage.ClickedReadyForReview({ pullRequest: makePullRequestTarget(1) })).expectExact(ready)
      s.resolve(
        RunThreadPullRequestAction,
        ThreadPullRequestsPanelMessage.FailedRunThreadPullRequestAction({ key: keyOf(1), message: 'Lost the connection to NOTREcode' }),
      ).expectExact(ReadThreadPullRequests.make({ threadId }))
      expect(s.model.actions[keyOf(1)]?.outcome).toMatchObject({ _tag: 'Failed' })
      expect(s.model.links).toMatchObject({ _tag: 'Success', waiting: true })
      s.resolve(ReadThreadPullRequests, linksRead([linkOf(1, { isDraft: true })]))

      s.send(ThreadPullRequestsPanelMessage.ClickedRetryPullRequestAction({ pullRequest: makePullRequestTarget(1) })).expectExact(ready)
      s.resolve(RunThreadPullRequestAction, ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({ key: keyOf(1), output: { _tag: 'Done' } }))
        .expectExact(ReadThreadPullRequests.make({ threadId }))
        .resolve(ReadThreadPullRequests, linksRead([linkOf(1)]))
      expect(s.model.actions[keyOf(1)]?.outcome).toEqual({ _tag: 'MarkedReady' })
    }),
  )

  it.effect('runs no action a row does not offer', () =>
    Effect.gen(function* () {
      const s = yield* storyWith([linkOf(2, { checksState: 'pending' })])
      s.send(ThreadPullRequestsPanelMessage.ClickedMerge({ pullRequest: makePullRequestTarget(2) }))
        .send(ThreadPullRequestsPanelMessage.ClickedReadyForReview({ pullRequest: makePullRequestTarget(2) }))
        .send(ThreadPullRequestsPanelMessage.ClickedFixChecks({ pullRequest: makePullRequestTarget(2) }))
        .send(ThreadPullRequestsPanelMessage.ClickedResolveConflicts({ pullRequest: makePullRequestTarget(2) }))
        .expectNone()
      expect(s.model).toMatchObject({ mergeDialog: null, actions: {} })
    }),
  )

  it.effect('hands nothing over when the row is gone by the time its checks are read', () =>
    Effect.gen(function* () {
      const s = yield* storyWith([linkOf(3, { checksState: 'failing' })])
      s.send(ThreadPullRequestsPanelMessage.ClickedFixChecks({ pullRequest: makePullRequestTarget(3) })).expectExact(
        ReadFailingChecks.make({ key: keyOf(3), pullRequest: makePullRequestTarget(3) }),
      )
      expect(s.model.actions[keyOf(3)]?.running).toBe('handoff')
      s.send(ThreadPullRequestsPanelMessage.ChangedThreadPullRequests()).resolve(ReadThreadPullRequests, linksRead([]))
      s.resolve(ReadFailingChecks, ThreadPullRequestsPanelMessage.SucceededReadFailingChecks({ key: keyOf(3), failingChecks: [] }))
      expect(s.model.actions[keyOf(3)]).toEqual({ running: null, outcome: null, lastAction: null })
    }),
  )
})
