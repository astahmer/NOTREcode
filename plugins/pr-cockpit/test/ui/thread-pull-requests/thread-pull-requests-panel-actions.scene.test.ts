import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { ThreadPullRequestEntry } from '../../../src/contracts/thread-pull-requests-contracts.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { PullRequestSnapshot, ThreadPullRequestLink } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makePullRequestSnapshot, makeThreadPullRequestLink } from '../../support/thread-link-fixtures.ts'
import type { PullRequestSnapshotOverrides } from '../../support/thread-link-fixtures.ts'
import { fixChecksPrompt, resolveConflictsPrompt } from '../../../src/ui/pull-request-actions/thread-handoff.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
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
const pushed = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const keyOf = (number: number) => `github.com/octo-org/octo-repo#${number}`
const row = (number: number) => Locator.attr('data-thread-pull-request', keyOf(number))
const inRow = (number: number, locator: Locator.Locator) => Locator.inside(row(number), locator)
const button = (name: string | RegExp) => HtmlLocator.role('button', { name })

const linkOf = (number: number, overrides: PullRequestSnapshotOverrides = {}): ThreadPullRequestLink =>
  makeThreadPullRequestLink({ number, snapshot: makePullRequestSnapshot({ title: `Change ${number}`, headBranch: `feature-${number}`, ...overrides }) })

const everyMethod = {
  status: 'clean',
  allowedMergeMethods: ['merge', 'squash', 'rebase'],
  defaultMergeMethod: 'rebase',
  viewerPermissions: ['merge', 'ready'],
  autoMergeAllowed: true,
} as const

const linksRead = (links: ReadonlyArray<ThreadPullRequestLink>, entries?: ReadonlyArray<ThreadPullRequestEntry>) => {
  const page = makeListedThreadPage(links)
  return ThreadPullRequestsPanelMessage.SucceededReadThreadPullRequests({
    page: entries === undefined || page.answer._tag !== 'Listed' ? page : { answer: { ...page.answer, entries }, receivedAtMillis: PAGE_RECEIVED_AT },
  })
}

const readLinks = ReadThreadPullRequests.make({ threadId })

const sceneWith = (links: ReadonlyArray<ThreadPullRequestLink>, entries?: ReadonlyArray<ThreadPullRequestEntry>) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadPullRequestsPanel, {})

    return s
      .resolve(ReadThreadPanelParams, ThreadPullRequestsPanelMessage.CompletedReadThreadPanelParams({ params: { threadId } }))
      .expectExact(readLinks)
      .resolve(ReadThreadPullRequests, linksRead(links, entries))
  })

const promptFactsOf = (number: number, snapshot: Pick<PullRequestSnapshot, 'title' | 'headBranch' | 'baseBranch'>) => ({
  number,
  title: snapshot.title,
  url: `https://github.com/octo-org/octo-repo/pull/${number}`,
  headBranch: snapshot.headBranch,
  baseBranch: snapshot.baseBranch,
})

describe('ThreadPullRequestsPanel actions', () => {
  it.effect('offers each row the button of its next action, and the status line’s words where none applies', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith([
        linkOf(1, { isDraft: true }),
        linkOf(2, { checksState: 'passing' }),
        linkOf(3, { checksState: 'failing' }),
        linkOf(4, { mergeability: 'conflicting' }),
        linkOf(5, { checksState: 'pending' }),
        linkOf(6, { merge: { ...everyMethod, status: 'blocked' } }),
        linkOf(8, { merge: { ...everyMethod, viewerPermissions: [] } }),
      ])
      s.expect(inRow(1, button('Ready for review')))
        .toExist()
        .expect(inRow(2, button('Merge')))
        .toExist()
        .expect(inRow(3, button('Fix checks')))
        .toHaveAttribute('data-tip', 'Puts a prompt in the message box of this thread, for you to review and send')
        .expect(inRow(4, button('Resolve conflicts')))
        .toExist()
        .expect(inRow(5, Locator.attr('data-pr-status-line')))
        .toHaveText('Checks running')
        .expect(inRow(6, Locator.attr('data-pr-status-line')))
        .toHaveText('Merging is blocked by the repository’s rules')
        .expect(inRow(8, Locator.attr('data-pr-status-line')))
        .toHaveText('Waiting for someone who can merge')
      for (const number of [5, 6, 8]) {
        expect(s.all(inRow(number, HtmlLocator.role('button', { name: /merge|ready|resolve|fix/iu })))).toEqual([])
      }
    }),
  )

  it.effect('offers no action on a forge that cannot run them', () =>
    Effect.gen(function* () {
      const draft = linkOf(1, { isDraft: true })
      const failing = linkOf(3, { checksState: 'failing' })
      const none = yield* sceneWith(
        [draft, failing],
        [
          { link: draft, forge: { forgeName: 'Example forge', capabilities: { actions: [], mergeMethods: [] } } },
          { link: failing, forge: null },
        ],
      )
      none
        .expect(inRow(1, Locator.attr('data-pr-status-line')))
        .toHaveText('Draft')
        .expect(inRow(3, Locator.attr('data-pr-status-line')))
        .toHaveText('Checks failing')
      expect(none.all(HtmlLocator.role('button', { name: /merge|ready|resolve|fix/iu }))).toEqual([])
    }),
  )

  it.effect('marks a row ready for review at once, busy while it runs, then says so', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith([linkOf(1, { isDraft: true })])
      s.click(inRow(1, button('Ready for review')))
        .expectExact(
          RunThreadPullRequestAction.make({ threadId, key: keyOf(1), pullRequest: makePullRequestTarget(1), action: PullRequestAction.cases.ready.make({}) }),
        )
        .expect(inRow(1, button('Marking ready…')))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(RunThreadPullRequestAction, ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({ key: keyOf(1), output: { _tag: 'Done' } }))
        .expect(inRow(1, Locator.attr('data-pr-action-outcome')))
        .toHaveText('Marked ready for review')
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead([linkOf(1)]))
        .expect(inRow(1, button('Ready for review')))
        .toBeAbsent()
    }),
  )

  it.effect('merges a row through the dialog: the repository’s methods with its default chosen, pinned to the head the row showed, once', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith([linkOf(2, { merge: everyMethod })])
      const merge = PullRequestAction.cases.merge.make({ method: 'merge', expectedHeadSha: head })
      s.click(inRow(2, button('Merge')))
        .expect(Locator.attr('data-pr-merge-dialog'))
        .toHaveText(/^Merge pull request\?.*#2 Change 2.*main ← feature-2/u)
      expect(s.all(Locator.attr('data-pr-merge-method')).map(node => [node.attrs?.['data-pr-merge-method'], node.props?.['checked']])).toEqual([
        ['merge', false],
        ['squash', false],
        ['rebase', true],
      ])
      s.fire(Locator.attr('data-pr-merge-method', 'merge'), 'change', { checked: true })
        .submit(Locator.tag('form'))
        .expectExact(RunThreadPullRequestAction.make({ threadId, key: keyOf(2), pullRequest: makePullRequestTarget(2), action: merge }))
        .submit(Locator.tag('form'))
        .expectExact(RunThreadPullRequestAction.make({ threadId, key: keyOf(2), pullRequest: makePullRequestTarget(2), action: merge }))
        .expect(Locator.attr('data-pr-merge-confirm'))
        .toHaveText('Merging…')
        .resolve(
          RunThreadPullRequestAction,
          ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({ key: keyOf(2), output: { _tag: 'HeadMoved', headSha: pushed } }),
        )
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead([linkOf(2, { merge: everyMethod, headSha: pushed })]))
        .expect(Locator.attr('data-pr-merge-dialog'))
        .toBeAbsent()
        .expect(inRow(2, HtmlLocator.role('alert')))
        .toHaveText('New commits were pushed since you opened this dialog.')
        .click(inRow(2, button('Review new commits')))
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead([linkOf(2, { merge: everyMethod, headSha: pushed })]))
        .expect(inRow(2, HtmlLocator.role('alert')))
        .toBeAbsent()
    }),
  )

  it.effect('shows a refused merge with the forge’s reason, and a failed one with Retry on its row', () =>
    Effect.gen(function* () {
      const squash = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: head })
      const s = yield* sceneWith([linkOf(2)])
      s.click(inRow(2, button('Merge')))
        .submit(Locator.tag('form'))
        .resolve(
          RunThreadPullRequestAction,
          ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({
            key: keyOf(2),
            output: { _tag: 'NotPermitted', message: 'Your GitHub permissions do not let you merge #2.' },
          }),
        )
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead([linkOf(2)]))
        .expect(inRow(2, HtmlLocator.role('alert')))
        .toHaveText('Your GitHub permissions do not let you merge #2.')
        .click(inRow(2, button('Merge')))
        .submit(Locator.tag('form'))
        .resolve(
          RunThreadPullRequestAction,
          ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({
            key: keyOf(2),
            output: { _tag: 'ForgeRequestFailed', host: ForgeHost.make('github.com'), forgeName: 'GitHub', message: 'a 502' },
          }),
        )
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead([linkOf(2)]))
        .expect(inRow(2, HtmlLocator.role('alert')))
        .toHaveText('GitHub could not do it: a 502')
        .click(inRow(2, button('Retry')))
        .expectExact(RunThreadPullRequestAction.make({ threadId, key: keyOf(2), pullRequest: makePullRequestTarget(2), action: squash }))
        .resolve(RunThreadPullRequestAction, ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({ key: keyOf(2), output: { _tag: 'Done' } }))
        .expect(inRow(2, Locator.attr('data-pr-action-outcome')))
        .toHaveText('Merged')
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead([linkOf(2, { state: 'merged', closedAt: '2026-12-13T11:59:00Z' })]))
    }),
  )

  it.effect('reads a row’s failing checks for Fix checks, then opens this thread and types the prompt into its message box', () =>
    Effect.gen(function* () {
      const failing = linkOf(3, { checksState: 'failing' })
      const failingChecks = [{ name: 'test', workflow: 'CI', detailsUrl: 'https://ci.example/runs/9' }]
      const s = yield* sceneWith([failing])
      s.click(inRow(3, button('Fix checks')))
        .expectExact(ReadFailingChecks.make({ key: keyOf(3), pullRequest: makePullRequestTarget(3) }))
        .expect(inRow(3, button('Preparing the prompt…')))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(ReadFailingChecks, ThreadPullRequestsPanelMessage.SucceededReadFailingChecks({ key: keyOf(3), failingChecks }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId } }),
          IslandEvents.RunCommand({
            command: 'composer.type',
            input: {
              text: fixChecksPrompt(promptFactsOf(3, failing.snapshot ?? makePullRequestSnapshot()), failingChecks),
              append: true,
              paragraph: true,
              thread: threadId,
            },
          }),
        )
        .expect(inRow(3, Locator.attr('data-pr-action-outcome')))
        .toHaveText('Prompt put in the message box of the thread: review it there, then send it.')

      const unreadable = yield* sceneWith([failing])
      unreadable
        .click(inRow(3, button('Fix checks')))
        .resolve(ReadFailingChecks, ThreadPullRequestsPanelMessage.FailedReadFailingChecks({ key: keyOf(3), message: 'GitHub could not be read' }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId } }),
          IslandEvents.RunCommand({
            command: 'composer.type',
            input: {
              text: fixChecksPrompt(promptFactsOf(3, failing.snapshot ?? makePullRequestSnapshot()), []),
              append: true,
              paragraph: true,
              thread: threadId,
            },
          }),
        )
    }),
  )

  it.effect('opens this thread and types a Resolve conflicts prompt into its message box, sending nothing', () =>
    Effect.gen(function* () {
      const conflicting = linkOf(4, { mergeability: 'conflicting' })
      const s = yield* sceneWith([conflicting])
      s.click(inRow(4, button('Resolve conflicts')))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId } }),
          IslandEvents.RunCommand({
            command: 'composer.type',
            input: {
              text: resolveConflictsPrompt(promptFactsOf(4, conflicting.snapshot ?? makePullRequestSnapshot())),
              append: true,
              paragraph: true,
              thread: threadId,
            },
          }),
        )
        .expectNone()
    }),
  )

  it.effect('keeps each row’s action to its row', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith([linkOf(1, { isDraft: true }), linkOf(2, { isDraft: true, updatedAt: '2026-12-13T09:00:00Z' })])
      s.click(inRow(1, button('Ready for review')))
        .expect(inRow(1, button('Marking ready…')))
        .toExist()
        .expect(inRow(2, button('Ready for review')))
        .toExist()
        .resolve(RunThreadPullRequestAction, ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({ key: keyOf(1), output: { _tag: 'Done' } }))
        .expect(inRow(2, Locator.attr('data-pr-action-outcome')))
        .toBeAbsent()
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead([linkOf(1), linkOf(2, { isDraft: true, updatedAt: '2026-12-13T09:00:00Z' })]))
    }),
  )
})
