import { Schema } from 'effect'

export const ForgeAction = Schema.Literals(['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'])
export type ForgeAction = typeof ForgeAction.Type

export const MergeMethod = Schema.Literals(['merge', 'squash', 'rebase'])
export type MergeMethod = typeof MergeMethod.Type

export const ForgeCapabilities = Schema.Struct({
  actions: Schema.Array(ForgeAction),
  mergeMethods: Schema.Array(MergeMethod),
})
export type ForgeCapabilities = typeof ForgeCapabilities.Type

export interface PermittedPullRequestActions {
  readonly actions: ReadonlyArray<ForgeAction>
  readonly mergeMethods: ReadonlyArray<MergeMethod>
}

export const permittedPullRequestActions = (
  capabilities: ForgeCapabilities,
  merge: { readonly viewerPermissions: ReadonlyArray<ForgeAction>; readonly allowedMergeMethods: ReadonlyArray<MergeMethod> },
): PermittedPullRequestActions => ({
  actions: capabilities.actions.filter(action => merge.viewerPermissions.includes(action)),
  mergeMethods: capabilities.mergeMethods.filter(method => merge.allowedMergeMethods.includes(method)),
})
