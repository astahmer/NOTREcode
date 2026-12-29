import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PullRequestActionsMenuChoice } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'
import { deleteBranchMenuEntries } from '../../../src/ui/pull-request-actions/delete-branch-menu-entry.ts'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import { makePullRequestDetail } from '../../support/pull-request-fixtures.ts'

const capabilities: ForgeCapabilities = {
  actions: ['merge', 'ready', 'close', 'reopen', 'delete-branch'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}

const contextOf = (overrides: Partial<Parameters<typeof makePullRequestDetail>[0]> = {}) => ({
  detail: makePullRequestDetail({
    number: 7,
    headBranch: 'feat/cleanup',
    state: 'merged',
    mergedAt: '2026-12-24T15:00:00Z',
    headBranchExists: true,
    ...overrides,
  }),
  menu: {
    capabilities,
    actionState: { running: null, outcome: null, lastAction: null },
    selectedMergeMethod: 'squash' as const,
  },
})

describe('deleteBranchMenuEntries', () => {
  it('offers the destructive last entry with a bin icon, the branch on a second line and the window choice', () => {
    const { detail, menu } = contextOf()
    expect(deleteBranchMenuEntries(detail, menu)).toEqual([
      {
        _tag: 'Entry',
        id: 'delete-branch',
        label: 'Delete branch',
        icon: iconMasks.trash,
        secondLine: 'feat/cleanup',
        tone: 'destructive',
        pendingWords: 'Deleting branch...',
        runs: 'delete-branch',
        choice: PullRequestActionsMenuChoice.cases.AskDeleteBranch.make({}),
      },
    ])
  })

  it.each([
    { what: 'the pull request is open', detail: { state: 'open' as const } },
    { what: 'the head branch is gone', detail: { headBranchExists: false } },
    {
      what: 'the viewer may not delete the branch',
      detail: {
        merge: {
          status: 'clean' as const,
          allowedMergeMethods: ['squash'] as const,
          defaultMergeMethod: 'squash' as const,
          viewerPermissions: ['merge'] as const,
          autoMergeAllowed: true,
        },
      },
    },
    { what: 'the branch name is empty', detail: { headBranch: '' } },
  ])('is not offered when $what', ({ detail }) => {
    const { detail: full, menu } = contextOf(detail)
    expect(deleteBranchMenuEntries(full, menu)).toEqual([])
  })

  it('is not offered when the forge cannot delete a branch', () => {
    const { detail } = contextOf()
    expect(deleteBranchMenuEntries(detail, { ...contextOf().menu, capabilities: { ...capabilities, actions: ['merge', 'ready'] } })).toEqual([])
  })
})
