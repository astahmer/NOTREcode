import { iconMasks } from '@notrecode/web-plugin/icons'
import { PullRequestAction, pullRequestActionRefusal } from '../../domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { PullRequestActionsMenuContext, PullRequestActionsMenuRow } from './pull-request-actions-menu.ts'

export const revertMenuEntries = (detail: PullRequestDetail, context: PullRequestActionsMenuContext): ReadonlyArray<PullRequestActionsMenuRow> => {
  const action = PullRequestAction.cases.revert.make({})
  const refusal = pullRequestActionRefusal(action, {
    capabilities: context.capabilities,
    merge: detail.merge,
    state: detail.state,
    isDraft: detail.isDraft,
    mergeability: detail.mergeability,
    autoMerge: detail.autoMerge,
    forgeName: 'This forge',
    number: detail.number,
  })
  if (refusal !== null) {
    return []
  }
  return [
    {
      _tag: 'Entry',
      id: 'revert',
      label: 'Revert changes',
      icon: iconMasks.undo,
      tone: 'normal',
      confirmWords: 'Confirm revert?',
      confirmTone: 'destructive',
      runs: 'revert',
      choice: { _tag: 'Run', action },
    },
  ]
}
