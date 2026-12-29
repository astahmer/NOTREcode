import { Schema } from 'effect'

export const PullRequestFileStatus = Schema.Literals(['added', 'modified', 'removed', 'renamed', 'copied', 'unchanged'])
export type PullRequestFileStatus = typeof PullRequestFileStatus.Type

// oxlint-disable-next-line antislop/no-export-bag -- the pull request file list seam: contracts, forge readers, commits, diffs and the file tree tests share the file schema, path guards, limits and page merging
export const isRepositoryFilePath = (path: string): boolean =>
  path.length > 0 && path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')

const isRepositoryFilePathCheck = Schema.makeFilter(
  (path: string) => isRepositoryFilePath(path) || 'expected a repository path without empty, . or .. segments',
)

export const RepositoryFilePath = Schema.String.check(isRepositoryFilePathCheck).annotate({
  description: 'A path inside a repository, with no empty, . or .. segment',
})
export type RepositoryFilePath = typeof RepositoryFilePath.Type

export const PullRequestFile = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  status: PullRequestFileStatus,
  additions: Schema.Int,
  deletions: Schema.Int,
  /** The file's unified diff hunks; `null` when the forge gives none (a binary file, a pure rename) or it is too large to carry. */
  patch: Schema.NullOr(Schema.String),
})
export type PullRequestFile = typeof PullRequestFile.Type

export const PullRequestFiles = Schema.Struct({
  files: Schema.Array(PullRequestFile),
  /** Whether the pull request changes more files than are listed. */
  truncated: Schema.Boolean,
  headSha: Schema.NullOr(Schema.String),
})
export type PullRequestFiles = typeof PullRequestFiles.Type

/** The patch text one answer carries: past it, files keep their counts and lose their patch. */
export const PATCH_CHARACTERS_LIMIT = 4_000_000

export const PULL_REQUEST_FILES_PAGE_SIZE = 100
export const PULL_REQUEST_FILES_FIRST_PAGES = 3
export const PULL_REQUEST_FILES_PAGE_LIMIT = 30
export const PULL_REQUEST_FILES_LIMIT = PULL_REQUEST_FILES_PAGE_SIZE * PULL_REQUEST_FILES_PAGE_LIMIT

export const PullRequestFilesPage = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(PULL_REQUEST_FILES_PAGE_LIMIT))

export interface PullRequestFilesReadRequest {
  readonly page?: number
  readonly expectedHeadSha?: string
}

export const mergePullRequestFiles = (existing: ReadonlyArray<PullRequestFile>, added: ReadonlyArray<PullRequestFile>): ReadonlyArray<PullRequestFile> => {
  const seen = new Set(existing.map(file => file.path))
  const merged = [...existing]
  for (const file of added) {
    if (!seen.has(file.path)) {
      seen.add(file.path)
      merged.push(file)
    }
  }
  return merged.length === existing.length && added.length === 0 ? existing : merged
}

export const withinPatchLimit = (files: ReadonlyArray<PullRequestFile>, limit: number = PATCH_CHARACTERS_LIMIT): ReadonlyArray<PullRequestFile> => {
  let left = limit
  return files.map(file => {
    if (file.patch === null) {
      return file
    }
    if (file.patch.length > left) {
      return { ...file, patch: null }
    }
    left -= file.patch.length
    return file
  })
}

export type MissingPatchReason = 'too-large' | 'moved-unchanged' | 'no-text'

/** Why a file has no patch: changed lines without one were too many to carry, no changed line at all is a move or not text. */
export const missingPatchReasonOf = (file: PullRequestFile): MissingPatchReason => {
  if (file.additions + file.deletions > 0) {
    return 'too-large'
  }
  return file.status === 'renamed' || file.status === 'copied' ? 'moved-unchanged' : 'no-text'
}

const OPEN_FILE_CHANGED_LINES = 400
const OPEN_FILES_CHANGED_LINES = 1500

/** The files whose diff shows before anyone folds one: each small enough to read, and together light enough to draw. */
export const initiallyOpenPaths = (files: ReadonlyArray<PullRequestFile>): ReadonlySet<string> => {
  const open = new Set<string>()
  let drawn = 0
  for (const file of files) {
    const changed = file.patch === null ? 0 : file.additions + file.deletions
    if (changed <= OPEN_FILE_CHANGED_LINES && drawn + changed <= OPEN_FILES_CHANGED_LINES) {
      open.add(file.path)
      drawn += changed
    }
  }
  return open
}
