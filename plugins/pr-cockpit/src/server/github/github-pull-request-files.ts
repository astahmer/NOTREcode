import { Schema } from 'effect'
import type { PullRequestFile, PullRequestFileStatus } from '../../domain/pull-request-files.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

/** GitHub's maximum page size. */
export const GITHUB_FILES_PAGE_SIZE = 100

// oxlint-disable-next-line antislop/no-export-bag -- the GitHub files read seam: file diff, commits and the GitHub strategy share the files page size, path builder, schemas, head sha and file mapper
export const gitHubPullRequestFilesPath = (pullRequest: PullRequestTarget, page: number): string =>
  `/repos/${pullRequest.repository}/pulls/${pullRequest.number}/files?per_page=${GITHUB_FILES_PAGE_SIZE}&page=${page}`

/** GitHub leaves `patch` out of a binary file, a file whose text did not change and one whose diff is too large. */
export const GitHubPullRequestFile = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optionalKey(Schema.String),
  status: Schema.Literals(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']),
  additions: Schema.Int,
  deletions: Schema.Int,
  patch: Schema.optionalKey(Schema.String),
  contents_url: Schema.optionalKey(Schema.String),
})

export const GitHubPullRequestFilesPage = Schema.Array(GitHubPullRequestFile)

/**
 * The head commit GitHub read this page at: its files name it in the address of their contents, and nowhere else. A
 * removed file is not in that commit, and its address names another one.
 */
export const headShaOfFilesPage = (page: typeof GitHubPullRequestFilesPage.Type): string | null => {
  const address = page.find(file => file.status !== 'removed' && file.contents_url !== undefined)?.contents_url
  return address === undefined || !URL.canParse(address) ? null : new URL(address).searchParams.get('ref')
}

/** `changed` is a change of the file's mode or type. */
const fileStatuses = {
  added: 'added',
  removed: 'removed',
  modified: 'modified',
  renamed: 'renamed',
  copied: 'copied',
  changed: 'modified',
  unchanged: 'unchanged',
} as const satisfies Record<(typeof GitHubPullRequestFile.Type)['status'], PullRequestFileStatus>

export const toPullRequestFile = (file: typeof GitHubPullRequestFile.Type): PullRequestFile => ({
  path: file.filename,
  previousPath: file.previous_filename ?? null,
  status: fileStatuses[file.status],
  additions: file.additions,
  deletions: file.deletions,
  patch: file.patch ?? null,
})
