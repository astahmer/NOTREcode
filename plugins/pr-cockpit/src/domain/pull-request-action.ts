import { Match, Schema } from 'effect'
import { MergeMethod } from './forge-capabilities.ts'
import type { ForgeAction, ForgeCapabilities } from './forge-capabilities.ts'
import type { PullRequestAutoMerge, PullRequestMergeFacts } from './pull-request-detail.ts'
import type { Mergeability, PullRequestState } from './pull-request.ts'

const ExpectedHeadSha = Schema.NonEmptyString.annotate({
  description: 'The head commit the person saw; the forge refuses the action when the head moved.',
})

export const PullRequestAction = Schema.TaggedUnion({
  ready: {},
  merge: {
    method: MergeMethod,
    expectedHeadSha: ExpectedHeadSha,
  },
  close: {},
  reopen: {},
  'enable-auto-merge': {
    method: MergeMethod,
    expectedHeadSha: ExpectedHeadSha,
  },
  'disable-auto-merge': {},
  'delete-branch': {
    expectedHeadSha: ExpectedHeadSha,
  },
  revert: {},
})
export type PullRequestAction = typeof PullRequestAction.Type

export const forgeActionOfPullRequestAction = (action: PullRequestAction): ForgeAction => action._tag

export const pullRequestWriteResults = {
  Done: {},
  HeadMoved: { headSha: Schema.String },
  NotPermitted: { message: Schema.String },
  Blocked: { message: Schema.String },
}

export const PullRequestActionResult = Schema.TaggedUnion(pullRequestWriteResults)
export type PullRequestActionResult = typeof PullRequestActionResult.Type

const actionVerbs = {
  ready: { any: 'mark a pull request ready for review', one: number => `mark #${number} ready for review` },
  merge: { any: 'merge a pull request', one: number => `merge #${number}` },
  close: { any: 'close a pull request', one: number => `close #${number}` },
  reopen: { any: 'reopen a pull request', one: number => `reopen #${number}` },
  'enable-auto-merge': { any: 'enable auto-merge on a pull request', one: number => `enable auto-merge on #${number}` },
  'disable-auto-merge': { any: 'disable auto-merge on a pull request', one: number => `disable auto-merge on #${number}` },
  'delete-branch': { any: 'delete a branch', one: number => `delete the branch of #${number}` },
  revert: { any: 'revert a pull request', one: number => `revert #${number}` },
} as const satisfies Readonly<Record<PullRequestAction['_tag'], { readonly any: string; readonly one: (number: number) => string }>>

const mergeMethodWords = {
  merge: { refused: 'merge commits', usable: 'a merge commit' },
  squash: { refused: 'squash merges', usable: 'squash' },
  rebase: { refused: 'rebase merges', usable: 'rebase' },
} as const satisfies Readonly<Record<MergeMethod, { readonly refused: string; readonly usable: string }>>

const mergeMethodRefusal = (action: { readonly method: MergeMethod }, capabilities: ForgeCapabilities, merge: PullRequestMergeFacts): string | null => {
  const usable = capabilities.mergeMethods.filter(method => merge.allowedMergeMethods.includes(method))
  if (usable.includes(action.method)) {
    return null
  }
  const instead = usable.length === 0 ? 'it allows no merge method' : `use ${usable.map(method => mergeMethodWords[method].usable).join(' or ')}`
  return `This repository does not allow ${mergeMethodWords[action.method].refused}: ${instead}.`
}

export interface PullRequestActionRefusalContext {
  readonly capabilities: ForgeCapabilities
  readonly merge: PullRequestMergeFacts
  readonly state: PullRequestState
  readonly isDraft: boolean
  readonly mergeability: Mergeability
  readonly autoMerge: PullRequestAutoMerge | null
  readonly forgeName: string
  readonly number: number
}

export interface PullRequestActionRefusalOptions {
  readonly forgeDecidesAutoMergeState?: boolean
}

export const pullRequestActionRefusal = (
  action: PullRequestAction,
  context: PullRequestActionRefusalContext,
  options: PullRequestActionRefusalOptions = {},
): string | null => {
  const needed = forgeActionOfPullRequestAction(action)
  const verb = actionVerbs[action._tag]
  const forgeDecidesAutoMergeState = options.forgeDecidesAutoMergeState === true
  if (!context.capabilities.actions.includes(needed)) {
    return `${context.forgeName} cannot ${verb.any} from PR Cockpit.`
  }
  if (action._tag === 'enable-auto-merge' && !context.merge.autoMergeAllowed) {
    return 'This repository does not allow auto-merge.'
  }
  if (!context.merge.viewerPermissions.includes(needed)) {
    return `Your ${context.forgeName} permissions do not let you ${verb.one(context.number)}.`
  }
  const number = context.number
  return Match.valueTags(action, {
    ready: () => null,
    close: () => null,
    reopen: () => null,
    merge: action => mergeMethodRefusal(action, context.capabilities, context.merge),
    'enable-auto-merge': action => {
      if (context.state !== 'open') {
        return `#${number} is not open: auto-merge can only be enabled on an open pull request.`
      }
      if (context.isDraft) {
        return `#${number} is a draft: mark it ready for review before enabling auto-merge.`
      }
      if (forgeDecidesAutoMergeState && context.autoMerge?.method === action.method) {
        return null
      }
      if (context.autoMerge !== null && !forgeDecidesAutoMergeState) {
        return `Auto-merge is already enabled on #${number}.`
      }
      if (context.mergeability === 'conflicting' || context.merge.status === 'conflicting') {
        return `#${number} conflicts with its base branch: resolve the conflicts before enabling auto-merge.`
      }
      const methodRefusal = mergeMethodRefusal(action, context.capabilities, context.merge)
      if (methodRefusal !== null) {
        return methodRefusal
      }
      if (context.merge.status === 'clean' || context.merge.status === 'unstable') {
        return `#${number} can be merged now: auto-merge is only for a pull request that cannot be merged at once.`
      }
      return null
    },
    'disable-auto-merge': () => (context.autoMerge === null && !forgeDecidesAutoMergeState ? `Auto-merge is not enabled on #${number}.` : null),
    'delete-branch': () => (context.state === 'open' ? `#${number} is still open: close or merge it before deleting its branch.` : null),
    revert: () => (context.state === 'merged' ? null : `#${number} is not merged: only a merged pull request can be reverted.`),
  })
}
