import type { PullRequestTextEdit } from '../../domain/pull-request-text-edit.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { GitHubRestRequest } from './github-port.ts'

export const gitHubPullRequestTextEditRequest = (pullRequest: PullRequestTarget, edit: PullRequestTextEdit): GitHubRestRequest => ({
  method: 'PATCH',
  path: `/repos/${pullRequest.repository}/pulls/${pullRequest.number}`,
  body: edit._tag === 'Title' ? { title: edit.title } : { body: edit.body },
})
