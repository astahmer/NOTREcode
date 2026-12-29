import { iconMasks } from '@notrecode/web-plugin/icons'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { autoMergeMenuControlOf, mergeMethodChoiceLabel } from './auto-merge-state.ts'
import { PullRequestActionsMenuChoice } from './pull-request-actions-menu.ts'
import type { PullRequestActionsMenuContext, PullRequestActionsMenuRow } from './pull-request-actions-menu.ts'

export const autoMergeMenuEntries = (detail: PullRequestDetail, context: PullRequestActionsMenuContext): ReadonlyArray<PullRequestActionsMenuRow> => {
  if (
    detail.state !== 'open' ||
    (!context.capabilities.actions.includes('enable-auto-merge') && !context.capabilities.actions.includes('disable-auto-merge'))
  ) {
    return []
  }
  const forgeName = context.forgeName ?? 'GitHub'
  const control = autoMergeMenuControlOf({
    detail,
    capabilities: context.capabilities,
    checksRollup: context.checksRollup ?? detail.checksState,
    selectedMethod: context.selectedMergeMethod,
    forgeName,
  })
  const rows: Array<PullRequestActionsMenuRow> = []
  if ((control.control === 'enable-auto-merge' || control.control === 'auto-merge-armed') && control.canMergeNow) {
    rows.push({
      _tag: 'Entry',
      id: 'merge-now',
      label: 'Merge now',
      icon: iconMasks.merge,
      tone: 'normal',
      choice: PullRequestActionsMenuChoice.cases.OpenMergeWindow.make({}),
    })
  }
  if (control.canDisable) {
    rows.push({
      _tag: 'Entry',
      id: 'disable-auto-merge',
      label: 'Disable auto-merge',
      icon: iconMasks.merge,
      tone: 'normal',
      runs: 'disable-auto-merge',
      choice: PullRequestActionsMenuChoice.cases.Run.make({ action: PullRequestAction.cases['disable-auto-merge'].make({}) }),
    })
  } else if (
    detail.autoMerge === null &&
    (control.control !== 'enable-auto-merge' || context.baseControl === 'fix') &&
    control.canEnable &&
    control.selectedMethod !== null
  ) {
    rows.push({
      _tag: 'Entry',
      id: 'enable-auto-merge',
      label: 'Enable auto-merge',
      icon: iconMasks.merge,
      tone: 'normal',
      confirmWords: 'Confirm auto-merge?',
      runs: 'enable-auto-merge',
      choice: PullRequestActionsMenuChoice.cases.Run.make({
        action: PullRequestAction.cases['enable-auto-merge'].make({ method: control.selectedMethod, expectedHeadSha: detail.headSha }),
      }),
    })
  }
  if (control.canMergeNow && control.selectedMethod !== null) {
    const allowed = context.capabilities.mergeMethods.filter(method => detail.merge.allowedMergeMethods.includes(method))
    if (allowed.length > 1) {
      if (rows.length > 0) {
        rows.push({ _tag: 'Separator', id: 'auto-merge-separator' })
      }
      rows.push({
        _tag: 'RadioGroup',
        id: 'merge-method',
        label: 'Merge method',
        value: control.selectedMethod,
        options: allowed.map(method => ({ method, label: mergeMethodChoiceLabel(method) })),
      })
    }
  }
  return rows
}
