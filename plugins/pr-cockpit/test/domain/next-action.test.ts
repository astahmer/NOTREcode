import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestListEntry } from '../support/pull-request-fixtures.ts'
import type { PermittedPullRequestActions } from '../../src/domain/forge-capabilities.ts'
import { nextPullRequestAction } from '../../src/domain/next-action.ts'

const everything: PermittedPullRequestActions = { actions: ['merge', 'ready'], mergeMethods: ['squash'] }

describe('nextPullRequestAction', () => {
  it('is resolve when the branch conflicts with its base, before anything else', () => {
    expect(nextPullRequestAction(makePullRequestListEntry({ mergeability: 'conflicting', isDraft: true, checksState: 'failing' }), everything)).toBe('resolve')
  })

  it('is ready for a draft the viewer may mark ready, and none when they may not', () => {
    const draft = makePullRequestListEntry({ isDraft: true, checksState: 'failing' })
    expect(nextPullRequestAction(draft, everything)).toBe('ready')
    expect(nextPullRequestAction(draft, { actions: ['merge'], mergeMethods: ['squash'] })).toBe('none')
  })

  it('is fix when checks fail', () => {
    expect(nextPullRequestAction(makePullRequestListEntry({ checksState: 'failing', reviewDecision: 'approved' }), everything)).toBe('fix')
  })

  it('is none while checks are still running', () => {
    expect(nextPullRequestAction(makePullRequestListEntry({ checksState: 'pending', reviewDecision: 'approved' }), everything)).toBe('none')
  })

  it('is merge otherwise, when merging is permitted and a merge method is allowed', () => {
    const green = makePullRequestListEntry({ checksState: 'passing', reviewDecision: 'approved' })
    expect(nextPullRequestAction(green, everything)).toBe('merge')
    expect(nextPullRequestAction(makePullRequestListEntry({ checksState: 'none' }), everything)).toBe('merge')
    expect(nextPullRequestAction(green, { actions: ['ready'], mergeMethods: ['squash'] })).toBe('none')
    expect(nextPullRequestAction(green, { actions: ['merge'], mergeMethods: [] })).toBe('none')
  })

  it('is none for a closed or merged pull request, conflicting or not', () => {
    expect(nextPullRequestAction(makePullRequestListEntry({ state: 'merged', checksState: 'passing' }), everything)).toBe('none')
    expect(nextPullRequestAction(makePullRequestListEntry({ state: 'closed', mergeability: 'conflicting' }), everything)).toBe('none')
  })
})
