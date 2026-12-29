import { iconMasks } from '@notrecode/web-plugin/icons'
import { PullRequestAction, pullRequestActionRefusal } from '../../domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { PullRequestActionsMenuChoice } from './pull-request-actions-menu.ts'
import type { PullRequestActionsMenuContext, PullRequestActionsMenuRow } from './pull-request-actions-menu.ts'

export const DELETE_BRANCH_ENTRY_ID = 'delete-branch'

export const deleteBranchMenuEntries = (detail: PullRequestDetail, context: PullRequestActionsMenuContext): ReadonlyArray<PullRequestActionsMenuRow> => {
  if (!detail.headBranchExists || detail.headSha === '' || detail.headBranch === '') {
    return []
  }
  const action = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: detail.headSha })
  const refusal = pullRequestActionRefusal(action, {
    capabilities: context.capabilities,
    merge: detail.merge,
    state: detail.state,
    isDraft: detail.isDraft,
    mergeability: detail.mergeability,
    autoMerge: detail.autoMerge,
    forgeName: 'The host',
    number: detail.number,
  })
  if (refusal !== null) {
    return []
  }
  return [
    {
      _tag: 'Entry',
      id: DELETE_BRANCH_ENTRY_ID,
      label: 'Delete branch',
      icon: iconMasks.trash,
      secondLine: detail.headBranch,
      tone: 'destructive',
      pendingWords: 'Deleting branch...',
      runs: 'delete-branch',
      choice: PullRequestActionsMenuChoice.cases.AskDeleteBranch.make({}),
    },
  ]
}
