import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestDetail, makePullRequestListEntry, makeRepositoryRef } from '../support/pull-request-fixtures.ts'
import { headBranchLabelOf, originHeadMatchOf, pullRequestThreadTitleOf, remoteBranchBaseOf } from '../../src/domain/pull-request-branch-checkout.ts'

const upstream = makeRepositoryRef({ owner: 'octo-org', name: 'octo-repo' })

describe('originHeadMatchOf', () => {
  it('finds a branch of the repository itself only on a clone of it, and a fork’s branch only on a fork its owner owns', () => {
    const sameRepository = makePullRequestDetail({ repository: upstream })
    expect(originHeadMatchOf(sameRepository, makeRepositoryRef({ owner: 'Octo-Org', name: 'Octo-Repo' }))).toBe('holds-head')
    expect(originHeadMatchOf(sameRepository, makeRepositoryRef({ owner: 'grace', name: 'octo-repo' }))).toBe('misses-head')

    const fromFork = makePullRequestDetail({ repository: upstream, isCrossRepository: true, headRepositoryOwner: 'Grace' })
    expect(originHeadMatchOf(fromFork, makeRepositoryRef({ owner: 'grace', name: 'octo-repo-fork' }))).toBe('holds-head-if-fork')
    expect(originHeadMatchOf(fromFork, upstream)).toBe('misses-head')
    expect(originHeadMatchOf(makePullRequestDetail({ repository: upstream, isCrossRepository: true, headRepositoryOwner: null }), upstream)).toBe('misses-head')
  })
})

describe('headBranchLabelOf', () => {
  it('names the owner of a fork’s branch only, while the account exists', () => {
    const headBranch = 'merge-queue'
    expect(headBranchLabelOf(makePullRequestListEntry({ headBranch }))).toBe('merge-queue')
    expect(headBranchLabelOf(makePullRequestListEntry({ headBranch, isCrossRepository: true, headRepositoryOwner: 'grace' }))).toBe('grace:merge-queue')
    expect(headBranchLabelOf(makePullRequestDetail({ headBranch, isCrossRepository: true, headRepositoryOwner: null }))).toBe('merge-queue')
  })
})

describe('remoteBranchBaseOf', () => {
  it('names the branch on origin as jj and git each name a remote branch', () => {
    expect(remoteBranchBaseOf('jj', 'feat/merge-queue')).toBe('feat/merge-queue@origin')
    expect(remoteBranchBaseOf('git', 'feat/merge-queue')).toBe('origin/feat/merge-queue')
  })
})

describe('pullRequestThreadTitleOf', () => {
  it('titles the thread with the number and the title on one line, within NOTREcode’s 200 characters', () => {
    expect(pullRequestThreadTitleOf({ number: makePullRequestDetail({ number: 7 }).number, title: 'Add the\n merge queue ' })).toBe('#7 Add the merge queue')

    const long = pullRequestThreadTitleOf({ number: makePullRequestDetail({ number: 7 }).number, title: 'x'.repeat(300) })
    expect(long).toHaveLength(200)
    expect(long.endsWith('…')).toBe(true)
  })
})
