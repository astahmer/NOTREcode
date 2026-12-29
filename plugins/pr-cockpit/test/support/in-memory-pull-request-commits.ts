import type { PullRequestCommit, PullRequestCommitFiles, PullRequestCommitFilesReadRequest, PullRequestCommits } from '../../src/domain/pull-request-commits.ts'
import { PULL_REQUEST_FILES_FIRST_PAGES, PULL_REQUEST_FILES_PAGE_SIZE, withinPatchLimit } from '../../src/domain/pull-request-files.ts'
import type { PullRequestFile } from '../../src/domain/pull-request-files.ts'

export interface InMemoryCommit extends PullRequestCommit {
  readonly parentSha?: string | null
  readonly files?: ReadonlyArray<PullRequestFile>
  readonly filesTruncated?: boolean
}

export interface InMemoryPullRequestCommits {
  readonly commits: ReadonlyArray<InMemoryCommit>
  readonly truncated: boolean
}

export const noInMemoryPullRequestCommits: InMemoryPullRequestCommits = { commits: [], truncated: false }

export const readInMemoryPullRequestCommits = (entry: InMemoryPullRequestCommits, headSha: string): PullRequestCommits => ({
  headSha,
  commits: entry.commits.map(({ sha, message, author, committedAt, isMerge }) => ({ sha, message, author, committedAt, isMerge })),
  truncated: entry.truncated,
})

const commitFilePage = (files: ReadonlyArray<PullRequestFile>, page: number): ReadonlyArray<PullRequestFile> =>
  withinPatchLimit(files.slice((page - 1) * PULL_REQUEST_FILES_PAGE_SIZE, page * PULL_REQUEST_FILES_PAGE_SIZE))

export const readInMemoryPullRequestCommitFiles = (
  entry: InMemoryPullRequestCommits,
  sha: string,
  request: PullRequestCommitFilesReadRequest = {},
): PullRequestCommitFiles | null => {
  const commit = entry.commits.find(candidate => candidate.sha === sha)
  if (commit === undefined) {
    return null
  }
  const all = commit.files ?? []
  if (request.page !== undefined) {
    const page = commitFilePage(all, request.page)
    return {
      sha: commit.sha,
      parentSha: commit.parentSha ?? null,
      isMerge: commit.isMerge,
      files: page,
      truncated: page.length === PULL_REQUEST_FILES_PAGE_SIZE,
    }
  }
  const pages: Array<ReadonlyArray<PullRequestFile>> = []
  let truncated = false
  for (let page = 1; page <= PULL_REQUEST_FILES_FIRST_PAGES; page += 1) {
    const read = commitFilePage(all, page)
    pages.push(read)
    truncated = read.length === PULL_REQUEST_FILES_PAGE_SIZE
    if (!truncated) {
      break
    }
  }
  return {
    sha: commit.sha,
    parentSha: commit.parentSha ?? null,
    isMerge: commit.isMerge,
    files: pages.flat(),
    truncated: truncated || (commit.filesTruncated ?? false),
  }
}
