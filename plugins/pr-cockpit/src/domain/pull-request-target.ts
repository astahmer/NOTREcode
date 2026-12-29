import { Schema } from 'effect'
import { ForgeHost, repositorySlug } from './forge-repository.ts'
import type { RepositoryRef } from './forge-repository.ts'
import { PullRequestNumber } from './pull-request.ts'

export const RepositorySlug = Schema.String.check(Schema.isPattern(/^[^/\s]+\/[^/\s]+$/u)).annotate({ description: 'owner/name, such as octo-org/octo-repo' })
export type RepositorySlug = typeof RepositorySlug.Type

export const PullRequestTarget = Schema.Struct({
  host: ForgeHost,
  repository: RepositorySlug,
  number: PullRequestNumber,
})
export type PullRequestTarget = typeof PullRequestTarget.Type

// oxlint-disable-next-line antislop/no-export-bag -- the pull request identity seam: every contract, forge strategy, UI module and test fixture builds, keys and compares pull request targets through it
export const pullRequestTargetOf = (pullRequest: { readonly repository: RepositoryRef; readonly number: PullRequestNumber }): PullRequestTarget => ({
  host: pullRequest.repository.host,
  repository: repositorySlug(pullRequest.repository),
  number: pullRequest.number,
})

export const repositoryOfTarget = (target: PullRequestTarget): RepositoryRef => {
  const [owner = '', name = ''] = target.repository.split('/')
  return { host: target.host, owner, name }
}

export const pullRequestTargetKey = (target: PullRequestTarget): string => `${target.host}/${target.repository}#${target.number}`.toLowerCase()

export const samePullRequestTarget = (left: PullRequestTarget, right: PullRequestTarget): boolean => pullRequestTargetKey(left) === pullRequestTargetKey(right)
