import { processState } from '@notrecode/kernel/process-state'
import { pullRequestListPagesAfter } from '../queries/list-pull-requests.ts'
import type { PullRequestListPage } from '../queries/list-pull-requests.ts'
import { pullRequestListArgsKey } from './pull-request-list-params.ts'
import type { ListPullRequestsArgs } from './pull-request-list-params.ts'

/** The layout mounts the panel's body again on new params (`IslandEvents.ParamsChanged`); only the island's module outlives that. */

const KEPT_ARGS = 20

interface PullRequestListMemo {
  firstPages: Map<string, PullRequestListPage>
  latest: { readonly args: ListPullRequestsArgs; readonly page: PullRequestListPage } | null
}

const memo = processState<PullRequestListMemo>({
  key: '@notrecode/pr-cockpit/pull-request-list-memo#memory',
  make: () => ({ firstPages: new Map(), latest: null }),
})

export const keepPullRequestListPage = (args: ListPullRequestsArgs, page: PullRequestListPage): void => {
  const key = pullRequestListArgsKey(args)
  const kept = memo.firstPages.get(key) ?? (memo.latest !== null && pullRequestListArgsKey(memo.latest.args) === key ? memo.latest.page : null)
  const stored = kept === null ? page : (pullRequestListPagesAfter([kept], page).at(0) ?? page)
  memo.firstPages.delete(key)
  memo.firstPages.set(key, stored)
  if (memo.firstPages.size > KEPT_ARGS) {
    const oldest = memo.firstPages.keys().next()
    if (oldest.done !== true) {
      memo.firstPages.delete(oldest.value)
    }
  }
  memo.latest = { args, page: stored }
}

export const recallPullRequestListPage = (args: ListPullRequestsArgs): { readonly args: ListPullRequestsArgs; readonly page: PullRequestListPage } | null => {
  const page = memo.firstPages.get(pullRequestListArgsKey(args))
  return page === undefined ? memo.latest : { args, page }
}
