import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { ForgeCapabilities } from '../../src/domain/forge-capabilities.ts'
import { PullRequestAction, pullRequestActionRefusal } from '../../src/domain/pull-request-action.ts'
import type { PullRequestActionRefusalContext } from '../../src/domain/pull-request-action.ts'
import type { PullRequestMergeFacts } from '../../src/domain/pull-request-detail.ts'
import type { Mergeability, PullRequestState } from '../../src/domain/pull-request.ts'

const everything: ForgeCapabilities = {
  actions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}
const writer: PullRequestMergeFacts = {
  status: 'clean',
  allowedMergeMethods: ['squash', 'rebase'],
  defaultMergeMethod: 'squash',
  viewerPermissions: ['merge', 'ready'],
  autoMergeAllowed: true,
}
const ready = PullRequestAction.cases.ready.make({})
const squash = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: 'f3c2a1b0' })
const close = PullRequestAction.cases.close.make({})
const reopen = PullRequestAction.cases.reopen.make({})
const enableAutoMerge = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: 'f3c2a1b0' })
const disableAutoMerge = PullRequestAction.cases['disable-auto-merge'].make({})
const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: 'f3c2a1b0' })
const revert = PullRequestAction.cases.revert.make({})

type Facts = Partial<Pick<PullRequestActionRefusalContext, 'state' | 'isDraft' | 'mergeability' | 'autoMerge'>>

const refusalOf = (action: PullRequestAction, capabilities = everything, merge: PullRequestMergeFacts = writer, facts: Facts = {}) =>
  pullRequestActionRefusal(action, {
    capabilities,
    merge,
    state: facts.state ?? 'open',
    isDraft: facts.isDraft ?? false,
    mergeability: facts.mergeability ?? 'mergeable',
    autoMerge: facts.autoMerge ?? null,
    forgeName: 'GitHub',
    number: 7,
  })

const writerWith = (
  permissions: ReadonlyArray<PullRequestActionRefusalContext['merge']['viewerPermissions'][number]>,
  overrides: Partial<PullRequestMergeFacts> = {},
) => ({
  ...writer,
  viewerPermissions: permissions,
  ...overrides,
})

const enableRefusal = (facts: Facts = {}, merge: PullRequestMergeFacts = writerWith(['enable-auto-merge'], { status: 'blocked' })) =>
  refusalOf(enableAutoMerge, everything, merge, facts)

const deleteBranchRefusal = (facts: Facts, merge: PullRequestMergeFacts = writerWith(['delete-branch'])) => refusalOf(deleteBranch, everything, merge, facts)

const revertRefusal = (state: PullRequestState, mergeability: Mergeability = 'mergeable') =>
  refusalOf(revert, everything, writerWith(['revert']), { state, mergeability })

describe('pullRequestActionRefusal', () => {
  it('lets an action run when the forge supports it and the viewer may run it', () => {
    expect(refusalOf(ready)).toBeNull()
    expect(refusalOf(squash)).toBeNull()
    expect(refusalOf(enableAutoMerge, everything, writerWith(['enable-auto-merge'], { status: 'blocked' }))).toBeNull()
    expect(refusalOf(disableAutoMerge, everything, writerWith(['disable-auto-merge']), { autoMerge: { method: 'squash' } })).toBeNull()
    expect(refusalOf(deleteBranch, everything, writerWith(['delete-branch']), { state: 'merged' })).toBeNull()
    expect(refusalOf(revert, everything, writerWith(['revert']), { state: 'merged' })).toBeNull()
  })

  it('refuses an action the forge cannot run from PR Cockpit', () => {
    expect(refusalOf(squash, { actions: ['ready'], mergeMethods: ['squash'] })).toBe('GitHub cannot merge a pull request from PR Cockpit.')
    expect(refusalOf(ready, { actions: ['merge'], mergeMethods: ['squash'] })).toBe('GitHub cannot mark a pull request ready for review from PR Cockpit.')
    expect(refusalOf(enableAutoMerge, { actions: ['ready'], mergeMethods: ['squash'] })).toBe(
      'GitHub cannot enable auto-merge on a pull request from PR Cockpit.',
    )
    expect(refusalOf(disableAutoMerge, { actions: ['ready'], mergeMethods: ['squash'] })).toBe(
      'GitHub cannot disable auto-merge on a pull request from PR Cockpit.',
    )
    expect(refusalOf(deleteBranch, { actions: ['ready'], mergeMethods: ['squash'] })).toBe('GitHub cannot delete a branch from PR Cockpit.')
    expect(refusalOf(revert, { actions: ['ready'], mergeMethods: ['squash'] })).toBe('GitHub cannot revert a pull request from PR Cockpit.')
  })

  it('refuses an action the viewer’s permissions do not allow on this pull request', () => {
    expect(refusalOf(squash, everything, writerWith(['ready']))).toBe('Your GitHub permissions do not let you merge #7.')
    expect(refusalOf(ready, everything, writerWith([]))).toBe('Your GitHub permissions do not let you mark #7 ready for review.')
    expect(refusalOf(enableAutoMerge, everything, writerWith([]))).toBe('Your GitHub permissions do not let you enable auto-merge on #7.')
    expect(refusalOf(disableAutoMerge, everything, writerWith([]))).toBe('Your GitHub permissions do not let you disable auto-merge on #7.')
    expect(refusalOf(deleteBranch, everything, writerWith([]))).toBe('Your GitHub permissions do not let you delete the branch of #7.')
    expect(refusalOf(revert, everything, writerWith([]))).toBe('Your GitHub permissions do not let you revert #7.')
  })

  it('lets close and reopen run when the forge and viewer allow them, and refuses each otherwise', () => {
    expect(refusalOf(close, everything, writerWith(['close']))).toBeNull()
    expect(refusalOf(reopen, everything, writerWith(['reopen']))).toBeNull()
    expect(refusalOf(close, { actions: ['merge'], mergeMethods: ['squash'] }, writerWith(['close']))).toBe(
      'GitHub cannot close a pull request from PR Cockpit.',
    )
    expect(refusalOf(reopen, { actions: ['merge'], mergeMethods: ['squash'] }, writerWith(['reopen']))).toBe(
      'GitHub cannot reopen a pull request from PR Cockpit.',
    )
    expect(refusalOf(close, everything, writerWith(['merge']))).toBe('Your GitHub permissions do not let you close #7.')
    expect(refusalOf(reopen, everything, writerWith(['merge']))).toBe('Your GitHub permissions do not let you reopen #7.')
  })

  it('refuses a merge method the repository does not allow, or the forge does not know, naming the ones it may use', () => {
    const mergeCommit = PullRequestAction.cases.merge.make({ method: 'merge', expectedHeadSha: 'f3c2a1b0' })
    expect(refusalOf(mergeCommit)).toBe('This repository does not allow merge commits: use squash or rebase.')
    expect(refusalOf(squash, { actions: ['merge'], mergeMethods: ['rebase'] })).toBe('This repository does not allow squash merges: use rebase.')
    expect(refusalOf(squash, everything, { ...writer, allowedMergeMethods: [] })).toBe(
      'This repository does not allow squash merges: it allows no merge method.',
    )
  })

  describe('enable-auto-merge', () => {
    it('refuses a repository where auto-merge is not allowed', () => {
      expect(enableRefusal({}, writerWith(['enable-auto-merge'], { status: 'blocked', autoMergeAllowed: false }))).toBe(
        'This repository does not allow auto-merge.',
      )
    })

    it('refuses a pull request that is not open', () => {
      expect(enableRefusal({ state: 'closed' })).toBe('#7 is not open: auto-merge can only be enabled on an open pull request.')
      expect(enableRefusal({ state: 'merged' })).toBe('#7 is not open: auto-merge can only be enabled on an open pull request.')
    })

    it('refuses a draft pull request', () => {
      expect(enableRefusal({ isDraft: true })).toBe('#7 is a draft: mark it ready for review before enabling auto-merge.')
    })

    it('refuses auto-merge already on', () => {
      expect(enableRefusal({ autoMerge: { method: 'squash' } })).toBe('Auto-merge is already enabled on #7.')
    })

    it('refuses a conflicting pull request, from its mergeability or its merge status', () => {
      expect(enableRefusal({ mergeability: 'conflicting' })).toBe('#7 conflicts with its base branch: resolve the conflicts before enabling auto-merge.')
      expect(enableRefusal({}, writerWith(['enable-auto-merge'], { status: 'conflicting' }))).toBe(
        '#7 conflicts with its base branch: resolve the conflicts before enabling auto-merge.',
      )
    })

    it('refuses a merge method the repository does not allow', () => {
      expect(enableRefusal({}, writerWith(['enable-auto-merge'], { status: 'blocked', allowedMergeMethods: ['rebase'] }))).toBe(
        'This repository does not allow squash merges: use rebase.',
      )
    })

    it('refuses a pull request that can be merged at once', () => {
      expect(enableRefusal({}, writerWith(['enable-auto-merge'], { status: 'clean' }))).toBe(
        '#7 can be merged now: auto-merge is only for a pull request that cannot be merged at once.',
      )
      expect(enableRefusal({}, writerWith(['enable-auto-merge'], { status: 'unstable' }))).toBe(
        '#7 can be merged now: auto-merge is only for a pull request that cannot be merged at once.',
      )
    })

    it('allows each status that cannot be merged at once', () => {
      for (const status of ['blocked', 'behind', 'unknown'] as const) {
        expect(enableRefusal({}, writerWith(['enable-auto-merge'], { status }))).toBeNull()
      }
    })
  })

  describe('disable-auto-merge', () => {
    it('refuses auto-merge that is not on', () => {
      expect(refusalOf(disableAutoMerge, everything, writerWith(['disable-auto-merge']))).toBe('Auto-merge is not enabled on #7.')
    })

    it('allows auto-merge that is on', () => {
      expect(refusalOf(disableAutoMerge, everything, writerWith(['disable-auto-merge']), { autoMerge: { method: 'merge' } })).toBeNull()
    })
  })

  describe('delete-branch', () => {
    it('refuses an open pull request', () => {
      expect(deleteBranchRefusal({ state: 'open' })).toBe('#7 is still open: close or merge it before deleting its branch.')
    })

    it('allows a closed or merged pull request', () => {
      expect(deleteBranchRefusal({ state: 'merged' })).toBeNull()
      expect(deleteBranchRefusal({ state: 'closed' })).toBeNull()
    })
  })

  describe('revert', () => {
    it('refuses a pull request that is not merged', () => {
      expect(revertRefusal('open')).toBe('#7 is not merged: only a merged pull request can be reverted.')
      expect(revertRefusal('closed')).toBe('#7 is not merged: only a merged pull request can be reverted.')
    })

    it('allows a merged pull request', () => {
      expect(revertRefusal('merged')).toBeNull()
    })
  })
})
