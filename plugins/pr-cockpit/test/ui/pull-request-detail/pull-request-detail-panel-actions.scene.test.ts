import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Effect } from 'effect'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestCheck } from '../../../src/domain/pull-request-checks.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestCheck, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { fixChecksPrompt, resolveConflictsPrompt } from '../../../src/ui/pull-request-actions/thread-handoff.ts'
import { GITHUB_CAPABILITIES, makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RunPullRequestAction,
  StartPullRequestThread,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const detailOf = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({
    number: 7,
    title: 'Add the merge queue',
    headBranch: 'merge-queue',
    baseBranch: 'main',
    isCrossRepository: true,
    headRepositoryOwner: 'grace',
    headSha: seenHead,
    merge: {
      status: 'clean',
      allowedMergeMethods: ['squash', 'rebase'],
      defaultMergeMethod: 'rebase',
      viewerPermissions: ['merge', 'ready', 'close', 'reopen'],
      autoMergeAllowed: true,
    },
    ...overrides,
  })

const linkedThread = (id: string, title: string, at: string): LinkedThread => ({ threadId: ThreadId.make(id), title, linkedAt: DateTime.makeUnsafe(at) })
const queueMerges = linkedThread('t1', 'Queue merges', '2026-12-13T09:00:00Z')

const reads = [
  ReadPullRequestDetail.make({ pullRequest: target }),
  ReadPullRequestChecks.make({ pullRequest: target }),
  ReadPullRequestLinkedThreads.make({ pullRequest: target }),
  ReadPullRequestActivity.make({ pullRequest: target }),
] as const

const readAgain = (overrides: PullRequestDetailOverrides = {}) => ({
  detail: makeFoundDetailPage(detailOf(overrides)),
  checks: makeFoundChecksPage([makePullRequestCheck()], overrides.headSha ?? seenHead),
})

const sceneWith = (
  options: {
    readonly detail?: PullRequestDetail
    readonly checks?: ReadonlyArray<PullRequestCheck>
    readonly threads?: ReadonlyArray<LinkedThread>
    readonly capabilities?: ForgeCapabilities
  } = {},
) =>
  Effect.gen(function* () {
    const detail = options.detail ?? detailOf()
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detail, undefined, options.capabilities ?? GITHUB_CAPABILITIES),
      checks: makeFoundChecksPage(options.checks ?? [makePullRequestCheck()], detail.headSha),
      linkedThreads: options.threads ?? [],
    })
  })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const mergeDialog = Locator.attr('data-pr-merge-dialog')
const confirm = Locator.attr('data-pr-merge-confirm')
const method = (name: string) => Locator.attr('data-pr-merge-method', name)

const ready = PullRequestAction.cases.ready.make({})
const rebaseAtSeenHead = PullRequestAction.cases.merge.make({ method: 'rebase', expectedHeadSha: seenHead })
const squashAtSeenHead = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: seenHead })

describe('PullRequestDetailPanel actions', () => {
  it.effect('marks a draft ready for review at once, busy while it runs, then says so until the refreshed pull request shows it', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ isDraft: true }) })
      s.expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'ready')
        .click(button('Ready for review'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: ready }))
        .expect(button('Marking ready…'))
        .toHaveAttribute('aria-busy', 'true')
        .expect(button('Marking ready…'))
        .toHaveAttribute('disabled', '')
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: ready, output: { _tag: 'Done' } }),
        )
        .expectExact(...reads)
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Marked ready for review')
      settleDetailReads(s, readAgain({ isDraft: false }))
        .expect(button('Merge'))
        .toExist()
        .expect(Locator.attr('data-pr-action-outcome'))
        .toBeAbsent()
    }),
  )

  it.effect('opens a merge dialog naming the pull request and its branches, offering only the repository’s methods with its default chosen', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.expect(mergeDialog)
        .toBeAbsent()
        .click(button('Merge'))
        .expect(mergeDialog)
        .toHaveText(/^Merge pull request\?.*#7 Add the merge queue.*main ← grace:merge-queue.*Merge method/u)
        .expect(Locator.attr('data-pr-merge-dialog-branches'))
        .toHaveAttribute('aria-label', 'Merging grace:merge-queue into main')
      expect(s.all(Locator.attr('data-pr-merge-method')).map(node => [node.attrs?.['data-pr-merge-method'], node.props?.['checked']])).toEqual([
        ['squash', false],
        ['rebase', true],
      ])
    }),
  )

  it.effect('merges with the chosen method, pinned to the head seen when the dialog opened, once however often Merge is pressed', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.click(button('Merge'))
        .fire(method('squash'), 'change', { checked: true })
        .submit(Locator.tag('form'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: squashAtSeenHead }))
        .expect(confirm)
        .toHaveText('Merging…')
        .expect(confirm)
        .toHaveAttribute('disabled', '')
        .submit(Locator.tag('form'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: squashAtSeenHead }))
        .subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detailOf({ headSha: pushedHead })) }),
        )
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: squashAtSeenHead }), ReadPullRequestActivity.make({ pullRequest: target }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: squashAtSeenHead, output: { _tag: 'Done' } }),
        )
        .expect(mergeDialog)
        .toBeAbsent()
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Merged')
      settleDetailReads(s, readAgain({ state: 'merged', headSha: pushedHead }))
    }),
  )

  it.effect('says when commits were pushed since the dialog opened, and reads the pull request again on Review new commits', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.click(button('Merge'))
        .submit(Locator.tag('form'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: rebaseAtSeenHead }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: rebaseAtSeenHead,
            output: { _tag: 'HeadMoved', headSha: pushedHead },
          }),
        )
        .expect(mergeDialog)
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toHaveText('New commits were pushed since you opened this dialog.')
      settleDetailReads(s, readAgain())
        .click(button('Review new commits'))
        .expectExact(...reads)
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
      settleDetailReads(s, readAgain({ headSha: pushedHead }))
    }),
  )

  it.effect('shows a blocked or refused merge with the forge’s reason, and a failed one with Retry, which sends the same merge again', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.click(button('Merge'))
        .submit(Locator.tag('form'))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: rebaseAtSeenHead,
            output: { _tag: 'Blocked', message: 'At least 1 approving review is required by reviewers with write access.' },
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('At least 1 approving review is required by reviewers with write access.')
        .expect(button('Merge'))
        .toExist()
      settleDetailReads(s, readAgain())

      const failed = yield* sceneWith()
      failed
        .click(button('Merge'))
        .submit(Locator.tag('form'))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: rebaseAtSeenHead,
            output: {
              _tag: 'ForgeRequestFailed',
              host: ForgeHost.make('github.com'),
              forgeName: 'GitHub',
              message: 'GitHub request failed: graphql answered 502',
            },
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('GitHub could not do it: GitHub request failed: graphql answered 502')
      settleDetailReads(failed, readAgain())
        .click(button('Retry'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: rebaseAtSeenHead }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.FailedRunPullRequestAction({
            pullRequest: target,
            action: rebaseAtSeenHead,
            message: 'Lost the connection to NOTREcode',
          }),
        )
        .expectExact(...reads)
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Lost the connection to NOTREcode')
      settleDetailReads(failed, readAgain())
    }),
  )

  it.effect('closes the merge dialog on Cancel without merging', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.click(button('Merge')).click(Locator.attr('data-pr-merge-cancel')).expect(mergeDialog).toBeAbsent().expectNone()
    }),
  )

  it.effect('puts a Fix checks prompt into the linked thread’s message box: opens the thread, then types the prompt, sending nothing', () =>
    Effect.gen(function* () {
      const failing = makePullRequestCheck({ name: 'test', status: 'failure', detailsUrl: 'https://ci.example/runs/9' })
      const s = yield* sceneWith({ checks: [makePullRequestCheck({ name: 'lint' }), failing], threads: [queueMerges] })
      const prompt = fixChecksPrompt(
        { number: 7, title: 'Add the merge queue', url: 'https://github.com/octo-org/octo-repo/pull/7', headBranch: 'merge-queue', baseBranch: 'main' },
        [{ name: 'test', workflow: 'CI', detailsUrl: 'https://ci.example/runs/9' }],
      )
      s.expect(button('Fix checks'))
        .toHaveAttribute('data-tip', 'Puts a prompt in the message box of “Queue merges”, for you to review and send')
        .click(button('Fix checks'))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
        )
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Prompt put in the message box of “Queue merges”: review it there, then send it.')
        .expectNone()
    }),
  )

  it.effect('hands Resolve conflicts to the most recently linked thread, naming it when several threads link the pull request', () =>
    Effect.gen(function* () {
      const newest = linkedThread('t2', 'Rework the queue', '2026-12-13T11:00:00Z')
      const s = yield* sceneWith({ detail: detailOf({ mergeability: 'conflicting' }), threads: [newest, queueMerges] })
      const prompt = resolveConflictsPrompt({
        number: 7,
        title: 'Add the merge queue',
        url: 'https://github.com/octo-org/octo-repo/pull/7',
        headBranch: 'merge-queue',
        baseBranch: 'main',
      })
      s.click(button('Resolve conflicts in “Rework the queue”')).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't2' } }),
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't2', title: 'Rework the queue' } }),
        IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't2' } }),
      )
    }),
  )

  it.effect('shows only the status line’s words on a forge that cannot run the actions', () =>
    Effect.gen(function* () {
      const none: ForgeCapabilities = { actions: [], mergeMethods: [] }
      const draft = yield* sceneWith({ detail: detailOf({ isDraft: true }), capabilities: none })
      draft
        .expect(Locator.attr('data-pr-status-line'))
        .toHaveText('Draft')
        .expect(button(/Ready for review/u))
        .toBeAbsent()

      const green = yield* sceneWith({ capabilities: none })
      green
        .expect(Locator.attr('data-pr-status-line'))
        .toHaveText('Waiting for someone who can merge')
        .expect(button(/^Merge/u))
        .toBeAbsent()

      const noMethodAllowed = yield* sceneWith({ capabilities: { actions: ['merge'], mergeMethods: ['merge'] } })
      noMethodAllowed.expect(button(/^Merge/u)).toBeAbsent()
    }),
  )

  it.effect('shows no More pull request actions button while the menu has no entries', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.expect(button('More pull request actions')).toBeAbsent()
    }),
  )
})

describe('PullRequestDetailPanel Start thread', () => {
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

  it.effect('starts a thread on the branch, busy while it runs, then opens it with nothing typed in its message box', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.expect(button('Start thread'))
        .toHaveAttribute('data-tip', 'Start a thread in a new workspace on grace:merge-queue')
        .click(button('Start thread'))
        .expectExact(StartPullRequestThread.make({ pullRequest: target }))
        .expect(button('Starting thread…'))
        .toHaveAttribute('disabled', '')
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }))
        .resolve(
          ReadPullRequestLinkedThreads,
          PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({
            output: { threads: [linkedThread('t9', '#7 Add the merge queue', '2026-12-14T09:00:00Z')] },
          }),
        )
        .expect(button('Start thread'))
        .toExist()
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('says why no thread started, and opens nothing', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const message = '#7’s branch grace:merge-queue lives in grace’s fork of octo-org/octo-repo, and no NOTREcode project has that fork as its origin.'
      s.click(button('Start thread'))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: { _tag: 'NoCheckout', message } }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(`Start thread: ${message}`)
        .expect(button('Start thread'))
        .toExist()
        .expectNone()
    }),
  )

  it.effect('opens the started thread but says so when it could not be linked to the pull request', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ isCrossRepository: false }) })
      s.click(button('Start thread'))
        .resolve(
          StartPullRequestThread,
          PullRequestDetailPanelMessage.SucceededStartPullRequestThread({
            output: { ...startedThread, vcs: 'jj', base: 'merge-queue@origin', linkFailure: 'GitHub could not be read: timeout' },
          }),
        )
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Start thread: The thread started, but is not linked to this pull request: GitHub could not be read: timeout')
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
        .expectNone()
    }),
  )

  it.effect('offers no thread on a pull request that is closed or merged', () =>
    Effect.gen(function* () {
      const merged = yield* sceneWith({ detail: detailOf({ state: 'merged', mergedAt: '2026-12-10T09:00:00Z' }) })
      merged.expect(button('Start thread')).toBeAbsent()
    }),
  )
})
