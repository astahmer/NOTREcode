import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import type { PullRequestStatusLine } from '../../../src/ui/components/pull-request-status-line.ts'
import {
  handoffButtonText,
  initialMergeMethod,
  openedMergeDialog,
  outcomeOfPullRequestActionOutput,
  pullRequestActionControlOf,
  pullRequestActionFailureWords,
  pullRequestActionSuccessWords,
  startedPullRequestAction,
} from '../../../src/ui/pull-request-actions/pull-request-action-state.ts'

const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const thread = { threadId: 't1', title: 'Queue merges', linkedCount: 1 }
const statusFor = (action: PullRequestStatusLine['action']): PullRequestStatusLine => ({ action, label: 'words', tone: 'neutral' })
const controlOf = (action: PullRequestStatusLine['action'], facts: Partial<Parameters<typeof pullRequestActionControlOf>[0]> = {}) =>
  pullRequestActionControlOf({ status: statusFor(action), mergeStatus: 'clean', headSha: head, handoff: thread, ...facts })

describe('pullRequestActionControlOf', () => {
  it('offers the button of the next action', () => {
    expect(controlOf('ready')).toBe('ready')
    expect(controlOf('merge')).toBe('merge')
    expect(controlOf('fix')).toBe('fix')
    expect(controlOf('resolve')).toBe('resolve')
    expect(controlOf('none')).toBe('status')
  })

  it('shows the words instead of Merge when the repository’s rules block it, or the head commit to pin it to is empty', () => {
    expect(controlOf('merge', { mergeStatus: 'blocked' })).toBe('status')
    expect(controlOf('merge', { headSha: '' })).toBe('status')
  })

  it('shows the words instead of Fix checks and Resolve conflicts when no thread is linked', () => {
    expect(controlOf('fix', { handoff: null })).toBe('status')
    expect(controlOf('resolve', { handoff: null })).toBe('status')
  })
})

describe('outcomeOfPullRequestActionOutput', () => {
  const ready = PullRequestAction.cases.ready.make({})
  const merge = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: head })
  const host = ForgeHost.make('github.com')

  it('reads each answer as what the pull request shows', () => {
    expect(outcomeOfPullRequestActionOutput(ready, { _tag: 'Done' })).toEqual({ _tag: 'MarkedReady' })
    expect(outcomeOfPullRequestActionOutput(merge, { _tag: 'Done' })).toEqual({ _tag: 'Merged' })
    expect(outcomeOfPullRequestActionOutput(PullRequestAction.cases.close.make({}), { _tag: 'Done' })).toEqual({ _tag: 'Closed' })
    expect(outcomeOfPullRequestActionOutput(PullRequestAction.cases.reopen.make({}), { _tag: 'Done' })).toEqual({ _tag: 'Reopened' })
    expect(outcomeOfPullRequestActionOutput(merge, { _tag: 'HeadMoved', headSha: 'abc' })).toEqual({ _tag: 'HeadMoved', headSha: 'abc' })
    expect(outcomeOfPullRequestActionOutput(merge, { _tag: 'Blocked', message: 'A review is required.' })).toEqual({
      _tag: 'Refused',
      message: 'A review is required.',
    })
    expect(outcomeOfPullRequestActionOutput(merge, { _tag: 'NotPermitted', message: 'No.' })).toEqual({ _tag: 'Refused', message: 'No.' })
    expect(
      outcomeOfPullRequestActionOutput(merge, {
        _tag: 'SignInRequired',
        host,
        forgeName: 'GitHub',
        reason: 'signed-out',
        message: 'Signed out',
        hint: 'Run `gh auth login`.',
      }),
    ).toEqual({ _tag: 'Failed', message: 'Signed out. Run `gh auth login`.', unknown: false })
    expect(outcomeOfPullRequestActionOutput(merge, { _tag: 'ForgeRequestFailed', host, forgeName: 'GitHub', message: 'a 502' })).toEqual({
      _tag: 'Failed',
      message: 'GitHub could not do it: a 502',
      unknown: false,
    })
    expect(
      outcomeOfPullRequestActionOutput(PullRequestAction.cases.revert.make({}), {
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        message: 'GitHub did not confirm whether the revert pull request was opened.',
        unknown: true,
      }),
    ).toEqual({
      _tag: 'Failed',
      message: 'GitHub could not do it: GitHub did not confirm whether the revert pull request was opened.',
      unknown: true,
    })
  })

  it('accepts the new actions as running and settles them with T3’s words', () => {
    const enableAutoMerge = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: head })
    const disableAutoMerge = PullRequestAction.cases['disable-auto-merge'].make({})
    const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: head })
    const revert = PullRequestAction.cases.revert.make({})

    expect(startedPullRequestAction(enableAutoMerge)).toMatchObject({ running: 'enable-auto-merge', outcome: null })
    expect(startedPullRequestAction(disableAutoMerge)).toMatchObject({ running: 'disable-auto-merge', outcome: null })
    expect(startedPullRequestAction(deleteBranch)).toMatchObject({ running: 'delete-branch', outcome: null })
    expect(startedPullRequestAction(revert)).toMatchObject({ running: 'revert', outcome: null })

    expect(outcomeOfPullRequestActionOutput(enableAutoMerge, { _tag: 'Done' })).toEqual({ _tag: 'AutoMergeEnabled' })
    expect(outcomeOfPullRequestActionOutput(disableAutoMerge, { _tag: 'Done' })).toEqual({ _tag: 'AutoMergeDisabled' })
    expect(outcomeOfPullRequestActionOutput(deleteBranch, { _tag: 'Done' })).toEqual({ _tag: 'BranchDeleted' })
    expect(outcomeOfPullRequestActionOutput(revert, { _tag: 'Done' })).toEqual({ _tag: 'RevertOpened' })
    expect(pullRequestActionSuccessWords(enableAutoMerge)).toBe('Auto-merge enabled')
    expect(pullRequestActionSuccessWords(disableAutoMerge)).toBe('Auto-merge disabled')
    expect(pullRequestActionSuccessWords(deleteBranch)).toBe('Branch deleted')
    expect(pullRequestActionSuccessWords(revert)).toBe('Revert pull request opened')
    expect(pullRequestActionFailureWords(enableAutoMerge)).toBe('Could not turn on auto-merge')
    expect(pullRequestActionFailureWords(disableAutoMerge)).toBe('Could not turn off auto-merge')
    expect(pullRequestActionFailureWords(deleteBranch)).toBe('Could not delete this branch')
    expect(pullRequestActionFailureWords(revert)).toBe('Could not open a revert pull request')
  })
})

describe('the merge dialog', () => {
  it('opens on the repository’s default method when it may be used, else on the first that may', () => {
    expect(initialMergeMethod(['merge', 'squash', 'rebase'], 'rebase')).toBe('rebase')
    expect(initialMergeMethod(['squash', 'rebase'], 'merge')).toBe('squash')
    expect(initialMergeMethod(['rebase'], null)).toBe('rebase')
    expect(initialMergeMethod([], 'squash')).toBeNull()
  })

  it('keeps the head commit seen when it opened, and does not open without a method or a head', () => {
    const facts = {
      pullRequest: makePullRequestTarget(7),
      number: 7,
      title: 'Add the merge queue',
      baseBranch: 'main',
      headBranch: 'merge-queue',
      headSha: head,
      methods: ['squash', 'rebase'] as const,
      defaultMethod: 'squash' as const,
    }
    expect(openedMergeDialog(facts)).toMatchObject({ headSha: head, method: 'squash', methods: ['squash', 'rebase'], submitting: false })
    expect(openedMergeDialog({ ...facts, methods: [] })).toBeNull()
    expect(openedMergeDialog({ ...facts, headSha: '' })).toBeNull()
  })
})

describe('handoffButtonText', () => {
  it('says which thread takes the prompt, in the label too when several threads link the pull request', () => {
    expect(handoffButtonText('fix', thread)).toEqual({
      label: 'Fix checks',
      tip: 'Puts a prompt in the message box of “Queue merges”, for you to review and send',
    })
    expect(handoffButtonText('resolve', { ...thread, linkedCount: 3 })).toEqual({
      label: 'Resolve conflicts in “Queue merges”',
      tip: 'Puts a prompt in the message box of “Queue merges”, the most recently linked of 3 threads, for you to review and send',
    })
    expect(handoffButtonText('fix', { threadId: 't1', title: null, linkedCount: 1 }).tip).toBe(
      'Puts a prompt in the message box of this thread, for you to review and send',
    )
  })
})
