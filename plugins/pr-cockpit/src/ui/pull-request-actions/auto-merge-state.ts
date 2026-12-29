import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { MergeMethod } from '../../domain/forge-capabilities.ts'
import type { ForgeCapabilities } from '../../domain/forge-capabilities.ts'
import { PullRequestAction, pullRequestActionRefusal } from '../../domain/pull-request-action.ts'
import type { PullRequestActionRefusalContext } from '../../domain/pull-request-action.ts'
import type { PullRequestDetail, PullRequestMergeFacts } from '../../domain/pull-request-detail.ts'
import type { ChecksState } from '../../domain/pull-request.ts'
import type { InlineConfirmState } from './inline-confirm.ts'
import type { PullRequestActionControl } from './pull-request-action-state.ts'

// oxlint-disable-next-line antislop/no-export-bag -- the auto-merge state seam: its menu entries, action view, detail panel and auto-merge tests share method labels, state schema, controls and settlement helpers
export const autoMergeMethodLabel = (method: MergeMethod): string => {
  switch (method) {
    case 'merge':
      return 'Auto-merge (merge)'
    case 'squash':
      return 'Auto-merge (squash and merge)'
    case 'rebase':
      return 'Auto-merge (rebase and merge)'
  }
}

export const mergeMethodChoiceLabel = (method: MergeMethod): string => {
  switch (method) {
    case 'merge':
      return 'Merge'
    case 'squash':
      return 'Squash and merge'
    case 'rebase':
      return 'Rebase and merge'
  }
}

export const autoMergeTooltip = (label: string): string => `${label}: the host will merge this on its own once its requirements are met`

const allowedAutoMergeMethods = (merge: PullRequestMergeFacts, capabilities: ForgeCapabilities): ReadonlyArray<MergeMethod> =>
  capabilities.mergeMethods.filter(method => merge.allowedMergeMethods.includes(method))

export const resolveAutoMergeMethod = (
  allowed: ReadonlyArray<MergeMethod>,
  defaultMethod: MergeMethod | null,
  selectedMethod: MergeMethod | null,
  armedMethod: MergeMethod | null = null,
): MergeMethod | null => {
  for (const method of [selectedMethod, armedMethod, defaultMethod]) {
    if (method !== null && allowed.includes(method)) {
      return method
    }
  }
  return allowed[0] ?? null
}

export const autoMergeMethodInForce = (
  detail: Pick<PullRequestDetail, 'merge' | 'autoMerge'>,
  capabilities: ForgeCapabilities,
  selectedMethod: MergeMethod | null,
): MergeMethod | null =>
  resolveAutoMergeMethod(allowedAutoMergeMethods(detail.merge, capabilities), detail.merge.defaultMergeMethod, selectedMethod, detail.autoMerge?.method ?? null)

export const AutoMergeState = Schema.Struct({
  selectedMethod: Schema.NullOr(MergeMethod),
  armedHeadSha: Schema.NullOr(Schema.String),
  confirmMethod: Schema.NullOr(MergeMethod),
})
export type AutoMergeState = typeof AutoMergeState.Type

export const initialAutoMergeState: AutoMergeState = { selectedMethod: null, armedHeadSha: null, confirmMethod: null }

export const AutoMergeMessage = UiSchema.TaggedEnum({
  SelectedMethod: { method: MergeMethod },
  PressedEnableAutoMerge: {},
  Disarmed: {},
})
export type AutoMergeMessage = typeof AutoMergeMessage.Type

const refusalContextOf = (detail: PullRequestDetail, capabilities: ForgeCapabilities, forgeName: string): PullRequestActionRefusalContext => ({
  capabilities,
  merge: detail.merge,
  state: detail.state,
  isDraft: detail.isDraft,
  mergeability: detail.mergeability,
  autoMerge: detail.autoMerge,
  forgeName,
  number: detail.number,
})

const canEnableAutoMerge = (detail: PullRequestDetail, capabilities: ForgeCapabilities, method: MergeMethod | null, forgeName: string): boolean =>
  method !== null &&
  detail.headSha !== '' &&
  pullRequestActionRefusal(
    PullRequestAction.cases['enable-auto-merge'].make({ method, expectedHeadSha: detail.headSha }),
    refusalContextOf(detail, capabilities, forgeName),
  ) === null

const canDisableAutoMerge = (detail: PullRequestDetail, capabilities: ForgeCapabilities, forgeName: string): boolean =>
  pullRequestActionRefusal(PullRequestAction.cases['disable-auto-merge'].make({}), refusalContextOf(detail, capabilities, forgeName)) === null

const canMergeNow = (detail: PullRequestDetail, capabilities: ForgeCapabilities, method: MergeMethod | null, forgeName: string): boolean =>
  method !== null &&
  detail.headSha !== '' &&
  detail.state === 'open' &&
  !detail.isDraft &&
  detail.mergeability !== 'conflicting' &&
  detail.merge.status !== 'conflicting' &&
  pullRequestActionRefusal(
    PullRequestAction.cases.merge.make({ method, expectedHeadSha: detail.headSha }),
    refusalContextOf(detail, capabilities, forgeName),
  ) === null

export const isConflicting = (detail: Pick<PullRequestDetail, 'mergeability' | 'merge'>): boolean =>
  detail.mergeability === 'conflicting' || detail.merge.status === 'conflicting'

const autoMergeStandaloneControlOf = (input: {
  readonly detail: PullRequestDetail
  readonly capabilities: ForgeCapabilities
  readonly checksRollup: ChecksState
  readonly selectedMethod: MergeMethod | null
  readonly forgeName: string
}): 'enable-auto-merge' | 'auto-merge-armed' | null => {
  const { detail } = input
  if (detail.state !== 'open') {
    return null
  }
  if (isConflicting(detail)) {
    return null
  }
  if (detail.isDraft) {
    return null
  }
  if (detail.autoMerge !== null) {
    return 'auto-merge-armed'
  }
  if (
    (input.checksRollup === 'pending' || input.checksRollup === 'failing') &&
    canEnableAutoMerge(detail, input.capabilities, input.selectedMethod, input.forgeName)
  ) {
    return 'enable-auto-merge'
  }
  return null
}

export interface AutoMergeControlFacts {
  readonly control: PullRequestActionControl
  readonly selectedMethod: MergeMethod | null
  readonly armedMethod: MergeMethod | null
  readonly enableMethod: MergeMethod | null
}

export const autoMergeControlOf = (input: {
  readonly detail: PullRequestDetail
  readonly capabilities: ForgeCapabilities
  readonly checksRollup: ChecksState
  readonly selectedMethod: MergeMethod | null
  readonly baseControl: PullRequestActionControl
  readonly forgeName: string
}): AutoMergeControlFacts => {
  const selectedMethod = autoMergeMethodInForce(input.detail, input.capabilities, input.selectedMethod)
  const standalone = autoMergeStandaloneControlOf({
    detail: input.detail,
    capabilities: input.capabilities,
    checksRollup: input.checksRollup,
    selectedMethod,
    forgeName: input.forgeName,
  })
  return {
    control: input.baseControl === 'fix' ? 'fix' : (standalone ?? input.baseControl),
    selectedMethod,
    armedMethod: input.detail.state === 'open' && input.detail.autoMerge !== null ? input.detail.autoMerge.method : null,
    enableMethod: selectedMethod,
  }
}

interface AutoMergeMenuControl {
  readonly control: 'enable-auto-merge' | 'auto-merge-armed' | null
  readonly selectedMethod: MergeMethod | null
  readonly canMergeNow: boolean
  readonly canEnable: boolean
  readonly canDisable: boolean
}

export const autoMergeMenuControlOf = (input: {
  readonly detail: PullRequestDetail
  readonly capabilities: ForgeCapabilities
  readonly checksRollup: ChecksState
  readonly selectedMethod: MergeMethod | null
  readonly forgeName: string
}): AutoMergeMenuControl => {
  const { detail } = input
  const selectedMethod = autoMergeMethodInForce(detail, input.capabilities, input.selectedMethod)
  const control = autoMergeStandaloneControlOf({ ...input, selectedMethod })
  return {
    control,
    selectedMethod,
    canMergeNow: canMergeNow(detail, input.capabilities, selectedMethod, input.forgeName),
    canEnable: detail.state === 'open' && canEnableAutoMerge(detail, input.capabilities, selectedMethod, input.forgeName),
    canDisable: detail.state === 'open' && detail.autoMerge !== null && canDisableAutoMerge(detail, input.capabilities, input.forgeName),
  }
}

export const clearAutoMergeArmedHead = (state: AutoMergeState): AutoMergeState =>
  state.armedHeadSha === null && state.confirmMethod === null ? state : { ...state, armedHeadSha: null, confirmMethod: null }

export const autoMergeAfterConfirm = (state: AutoMergeState, actionId: string, headSha: string, method: MergeMethod | null = null): AutoMergeState =>
  actionId === 'enable-auto-merge' && headSha !== '' && method !== null
    ? { ...state, armedHeadSha: headSha, confirmMethod: method }
    : clearAutoMergeArmedHead(state)

interface NormalizedAutoMerge {
  readonly state: AutoMergeState
  readonly clearEnableConfirm: boolean
}

export const normalizeAutoMergeAfterDetail = (
  state: AutoMergeState,
  detail: PullRequestDetail,
  capabilities: ForgeCapabilities,
  previousArmedMethod: MergeMethod | null = null,
): NormalizedAutoMerge => {
  const allowed = allowedAutoMergeMethods(detail.merge, capabilities)
  const armedOnGitHub = detail.autoMerge?.method ?? null
  const chosen = armedOnGitHub !== null && armedOnGitHub !== previousArmedMethod ? armedOnGitHub : state.selectedMethod
  const selectedMethod = chosen !== null && !allowed.includes(chosen) ? null : chosen
  const methodInForce = resolveAutoMergeMethod(allowed, detail.merge.defaultMergeMethod, selectedMethod, armedOnGitHub)
  const stillArmed =
    state.armedHeadSha !== null &&
    state.armedHeadSha === detail.headSha &&
    detail.state === 'open' &&
    !detail.isDraft &&
    !isConflicting(detail) &&
    detail.autoMerge === null &&
    detail.merge.autoMergeAllowed &&
    detail.merge.status !== 'clean' &&
    detail.merge.status !== 'unstable' &&
    capabilities.actions.includes('enable-auto-merge') &&
    detail.merge.viewerPermissions.includes('enable-auto-merge') &&
    state.confirmMethod !== null &&
    state.confirmMethod === methodInForce
  const clearEnableConfirm = state.armedHeadSha !== null && !stillArmed
  const armedHeadSha = stillArmed ? state.armedHeadSha : null
  const confirmMethod = stillArmed ? state.confirmMethod : null
  const next =
    selectedMethod === state.selectedMethod && armedHeadSha === state.armedHeadSha && confirmMethod === state.confirmMethod
      ? state
      : { ...state, selectedMethod, armedHeadSha, confirmMethod }
  return { state: next, clearEnableConfirm }
}

export const clearEnableAutoMergeConfirm = (confirm: InlineConfirmState | null, clear: boolean): InlineConfirmState | null =>
  clear && confirm?.actionId === 'enable-auto-merge' ? null : confirm
