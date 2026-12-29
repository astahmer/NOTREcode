import { Schema } from 'effect'
import type { PermittedPullRequestActions } from './forge-capabilities.ts'
import type { PullRequestListEntry } from './pull-request.ts'

export const NextPullRequestAction = Schema.Literals(['resolve', 'ready', 'fix', 'merge', 'none'])
export type NextPullRequestAction = typeof NextPullRequestAction.Type

export const nextPullRequestAction = (
  entry: Pick<PullRequestListEntry, 'state' | 'mergeability' | 'isDraft' | 'checksState'>,
  permitted: PermittedPullRequestActions,
): NextPullRequestAction => {
  if (entry.state !== 'open') {
    return 'none'
  }
  if (entry.mergeability === 'conflicting') {
    return 'resolve'
  }
  if (entry.isDraft) {
    return permitted.actions.includes('ready') ? 'ready' : 'none'
  }
  if (entry.checksState === 'failing') {
    return 'fix'
  }
  if (entry.checksState === 'pending') {
    return 'none'
  }
  return permitted.actions.includes('merge') && permitted.mergeMethods.length > 0 ? 'merge' : 'none'
}
