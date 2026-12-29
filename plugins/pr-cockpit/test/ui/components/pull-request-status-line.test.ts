import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { PermittedPullRequestActions } from '../../../src/domain/forge-capabilities.ts'
import { makePullRequestDetail } from '../../support/pull-request-fixtures.ts'
import { pullRequestStatusLine } from '../../../src/ui/components/pull-request-status-line.ts'

const everything: PermittedPullRequestActions = { actions: ['merge', 'ready', 'close', 'reopen'], mergeMethods: ['squash'] }
const nothing: PermittedPullRequestActions = { actions: [], mergeMethods: [] }

const lineOf = (overrides: Parameters<typeof makePullRequestDetail>[0], checks: 'passing' | 'failing' | 'pending' | 'none', permitted = everything) => {
  const line = pullRequestStatusLine(makePullRequestDetail(overrides), permitted, checks)
  return [line.action, line.label, line.tone]
}

describe('pullRequestStatusLine', () => {
  it('says what the next action is, for each next action', () => {
    expect(lineOf({ mergeability: 'conflicting' }, 'failing')).toEqual(['resolve', 'Has conflicts', 'danger'])
    expect(lineOf({ isDraft: true }, 'passing')).toEqual(['ready', 'Draft', 'neutral'])
    expect(lineOf({}, 'failing')).toEqual(['fix', 'Checks failing', 'danger'])
    expect(lineOf({}, 'passing')).toEqual(['merge', 'Ready to merge', 'success'])
    expect(lineOf({}, 'none')).toEqual(['merge', 'Ready to merge', 'success'])
    expect(lineOf({}, 'pending')).toEqual(['none', 'Checks running', 'waiting'])
  })

  it('follows the newest checks rollup the panel holds, not the detail’s older one', () => {
    expect(lineOf({ checksState: 'passing' }, 'failing')).toEqual(['fix', 'Checks failing', 'danger'])
  })

  it('says when the repository’s rules block a merge the next action would otherwise be', () => {
    const merge = {
      status: 'blocked',
      allowedMergeMethods: ['squash'],
      defaultMergeMethod: 'squash',
      viewerPermissions: ['merge'],
      autoMergeAllowed: true,
    } as const
    expect(lineOf({ merge }, 'passing')).toEqual(['merge', 'Merging is blocked by the repository’s rules', 'waiting'])
  })

  it('says a draft is a draft, and who must merge, when the viewer may do neither', () => {
    expect(lineOf({ isDraft: true }, 'passing', nothing)).toEqual(['none', 'Draft', 'neutral'])
    expect(lineOf({}, 'passing', nothing)).toEqual(['none', 'Waiting for someone who can merge', 'waiting'])
  })

  it('says a merged or closed pull request is done', () => {
    expect(lineOf({ state: 'merged' }, 'passing')).toEqual(['none', 'Merged', 'neutral'])
    expect(lineOf({ state: 'closed', mergeability: 'conflicting' }, 'failing')).toEqual(['none', 'Closed without merging', 'neutral'])
  })
})
