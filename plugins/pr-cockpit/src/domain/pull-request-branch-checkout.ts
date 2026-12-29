import { Schema } from 'effect'
import { repositoryKey } from './forge-repository.ts'
import type { RepositoryRef } from './forge-repository.ts'
import type { PullRequestDetail } from './pull-request-detail.ts'
import type { PullRequestListEntry } from './pull-request.ts'

export const BRANCH_REMOTE = 'origin'

export const CheckoutVcs = Schema.Literals(['jj', 'git'])
export type CheckoutVcs = typeof CheckoutVcs.Type

const THREAD_TITLE_MAX_LENGTH = 200

export type OriginHeadMatch = 'holds-head' | 'holds-head-if-fork' | 'misses-head'

// oxlint-disable-next-line antislop/no-export-bag -- the branch checkout seam: the start-thread contract and operation, filters, branches view and checkout tests share branch labels, remote matching and thread titles
export const originHeadMatchOf = (detail: PullRequestDetail, origin: RepositoryRef): OriginHeadMatch => {
  if (!detail.isCrossRepository) {
    return repositoryKey(origin) === repositoryKey(detail.repository) ? 'holds-head' : 'misses-head'
  }
  const headOwner = detail.headRepositoryOwner
  return headOwner !== null && origin.host === detail.repository.host && origin.owner.toLowerCase() === headOwner.toLowerCase()
    ? 'holds-head-if-fork'
    : 'misses-head'
}

export const sameRepository = (left: RepositoryRef, right: RepositoryRef): boolean => repositoryKey(left) === repositoryKey(right)

export type PullRequestHead = Pick<PullRequestListEntry, 'headBranch' | 'isCrossRepository' | 'headRepositoryOwner'>

export const headBranchLabelOf = (head: PullRequestHead): string =>
  head.isCrossRepository && head.headRepositoryOwner !== null ? `${head.headRepositoryOwner}:${head.headBranch}` : head.headBranch

export const remoteBranchBaseOf = (vcs: CheckoutVcs, branch: string): string => (vcs === 'jj' ? `${branch}@${BRANCH_REMOTE}` : `${BRANCH_REMOTE}/${branch}`)

export const pullRequestThreadTitleOf = (detail: Pick<PullRequestDetail, 'number' | 'title'>): string => {
  const title = `#${detail.number} ${detail.title}`.replaceAll(/\s+/gu, ' ').trim()
  return title.length <= THREAD_TITLE_MAX_LENGTH ? title : `${title.slice(0, THREAD_TITLE_MAX_LENGTH - 1).trimEnd()}…`
}
