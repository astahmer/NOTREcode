import { DateTime } from 'effect'
import { ForgeHost, RepositoryRef } from '../../src/domain/forge-repository.ts'
import { PullRequestActivity, PullRequestComment, ReviewThread, SubmittedReview } from '../../src/domain/pull-request-activity.ts'
import { PullRequestCheck } from '../../src/domain/pull-request-checks.ts'
import { PullRequestCommit } from '../../src/domain/pull-request-commits.ts'
import { PullRequestDetail } from '../../src/domain/pull-request-detail.ts'
import { PullRequestFile } from '../../src/domain/pull-request-files.ts'
import { PullRequestTimeline, TimelineCommit } from '../../src/domain/pull-request-timeline.ts'
import { PullRequestTarget, pullRequestTargetOf } from '../../src/domain/pull-request-target.ts'
import { PullRequestListEntry, PullRequestNumber } from '../../src/domain/pull-request.ts'

export const makeRepositoryRef = (overrides: Partial<{ host: string; owner: string; name: string }> = {}): RepositoryRef =>
  RepositoryRef.make({
    host: ForgeHost.make(overrides.host ?? 'github.com'),
    owner: overrides.owner ?? 'octo-org',
    name: overrides.name ?? 'octo-repo',
  })

export type PullRequestListEntryOverrides = Partial<Omit<PullRequestListEntry, 'number' | 'createdAt' | 'updatedAt'>> & {
  readonly number?: number
  readonly createdAt?: string
  readonly updatedAt?: string
}

export const makePullRequestListEntry = (overrides: PullRequestListEntryOverrides = {}): PullRequestListEntry => {
  const { number = 1, createdAt = '2026-12-01T09:00:00Z', updatedAt = createdAt, ...fields } = overrides
  const repository = fields.repository ?? makeRepositoryRef()
  return PullRequestListEntry.make({
    repository,
    number: PullRequestNumber.make(number),
    title: `Pull request ${number}`,
    url: `https://${repository.host}/${repository.owner}/${repository.name}/pull/${number}`,
    state: 'open',
    isDraft: false,
    author: { login: 'someone-else', avatarUrl: 'https://avatars.example/someone-else' },
    headBranch: `feature-${number}`,
    baseBranch: 'main',
    isCrossRepository: false,
    headRepositoryOwner: repository.owner,
    labels: [],
    checksState: 'none',
    reviewDecision: 'none',
    mergeability: 'mergeable',
    changeSize: null,
    involvement: 'other',
    ...fields,
    createdAt: DateTime.makeUnsafe(createdAt),
    updatedAt: DateTime.makeUnsafe(updatedAt),
  })
}

export const FIXTURE_HEAD_SHA = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'

export type PullRequestDetailOverrides = PullRequestListEntryOverrides &
  Partial<Omit<PullRequestDetail, keyof PullRequestListEntry | 'mergedAt' | 'closedAt'>> & {
    readonly mergedAt?: string | null
    readonly closedAt?: string | null
  }

export const makePullRequestDetail = (overrides: PullRequestDetailOverrides = {}): PullRequestDetail => {
  const {
    mergedAt = null,
    closedAt = null,
    body = '',
    viewerMayEdit = true,
    reviewers = [],
    commentCount = 0,
    commitCount = 1,
    headSha = FIXTURE_HEAD_SHA,
    merge,
    viewerMayLabel = true,
    autoMerge = null,
    headRepository,
    headBranchExists = true,
    ...entryOverrides
  } = overrides
  const entry = makePullRequestListEntry(entryOverrides)
  return PullRequestDetail.make({
    ...entry,
    body,
    viewerMayEdit,
    reviewers,
    commentCount,
    commitCount,
    headSha,
    mergedAt: mergedAt === null ? null : DateTime.makeUnsafe(mergedAt),
    closedAt: closedAt === null ? null : DateTime.makeUnsafe(closedAt),
    merge: merge ?? {
      status: 'clean',
      allowedMergeMethods: ['squash', 'rebase'],
      defaultMergeMethod: 'squash',
      viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'],
      autoMergeAllowed: true,
    },
    viewerMayLabel,
    autoMerge,
    headRepository: headRepository === undefined ? `${entry.repository.owner}/${entry.repository.name}` : headRepository,
    headBranchExists,
  })
}

export const makePullRequestTarget = (number = 1): PullRequestTarget =>
  PullRequestTarget.make(pullRequestTargetOf({ repository: makeRepositoryRef(), number: PullRequestNumber.make(number) }))

export type PullRequestCheckOverrides = Partial<Omit<PullRequestCheck, 'startedAt' | 'completedAt'>> & {
  readonly startedAt?: string | null
  readonly completedAt?: string | null
}

export const makePullRequestCheck = (overrides: PullRequestCheckOverrides = {}): PullRequestCheck => {
  const { startedAt = '2026-12-13T10:00:00Z', completedAt = '2026-12-13T10:05:00Z', ...fields } = overrides
  return PullRequestCheck.make({
    name: 'test',
    workflow: 'CI',
    status: 'success',
    detailsUrl: 'https://ci.example/runs/1',
    isRequired: null,
    ...fields,
    startedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
    completedAt: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
  })
}

export const makePullRequestFile = (overrides: Partial<PullRequestFile> = {}): PullRequestFile =>
  PullRequestFile.make({
    path: 'src/queue.ts',
    previousPath: null,
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch: '@@ -1,2 +1,2 @@ export const queue\n const size = 1\n-const open = false\n+const open = true',
    ...overrides,
  })

export type PullRequestCommitOverrides = Partial<Omit<PullRequestCommit, 'committedAt'>> & {
  readonly committedAt?: string
}

export const makePullRequestCommit = (overrides: PullRequestCommitOverrides = {}): PullRequestCommit => {
  const { committedAt = '2026-12-10T09:00:00Z', ...fields } = overrides
  return PullRequestCommit.make({
    sha: FIXTURE_HEAD_SHA,
    message: 'Add the commit picker',
    author: 'ada',
    isMerge: false,
    ...fields,
    committedAt: DateTime.makeUnsafe(committedAt),
  })
}

type RemarkOverrides<Remark extends { readonly createdAt: unknown; readonly editedAt: unknown }> = Partial<Omit<Remark, 'createdAt' | 'editedAt'>> & {
  readonly createdAt?: string
  readonly editedAt?: string | null
}

const remarkFields = (id: string, createdAt: string, editedAt: string | null) => ({
  id,
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  url: `https://github.com/octo-org/octo-repo/pull/1#${id}`,
  isHidden: false,
  reactions: [],
  createdAt: DateTime.makeUnsafe(createdAt),
  editedAt: editedAt === null ? null : DateTime.makeUnsafe(editedAt),
})

export const makePullRequestComment = (overrides: RemarkOverrides<PullRequestComment> = {}): PullRequestComment => {
  const { id = 'comment-1', createdAt = '2026-12-13T10:00:00Z', editedAt = null, ...fields } = overrides
  return PullRequestComment.make({ ...remarkFields(id, createdAt, editedAt), body: 'Does this queue ever drain?', viewerCanEdit: false, ...fields })
}

export const makeSubmittedReview = (overrides: RemarkOverrides<SubmittedReview> = {}): SubmittedReview => {
  const { id = 'review-1', createdAt = '2026-12-13T11:00:00Z', editedAt = null, ...fields } = overrides
  return SubmittedReview.make({
    ...remarkFields(id, createdAt, editedAt),
    body: 'Looks good.',
    state: 'approved',
    commitSha: FIXTURE_HEAD_SHA,
    viewerDidAuthor: false,
    ...fields,
  })
}

export const makeReviewThread = (overrides: Partial<ReviewThread> = {}): ReviewThread =>
  ReviewThread.make({
    id: 'thread-1',
    path: 'src/queue.ts',
    side: 'new',
    line: 2,
    startLine: null,
    diffHunk: '@@ -1,2 +1,2 @@ export const queue\n const size = 1\n-const open = false\n+const open = true',
    isResolved: false,
    isOutdated: false,
    viewerCanReply: true,
    viewerCanToggleResolved: true,
    comments: [makePullRequestComment({ id: 'thread-comment-1', body: 'Why open by default?' })],
    nextCommentsCursor: null,
    ...overrides,
  })

export const makePullRequestActivity = (overrides: Partial<PullRequestActivity> = {}): PullRequestActivity => {
  const {
    comments = [],
    reviews = [],
    threads = [],
    truncated = false,
    threadsTruncated = false,
    reviewsTruncated = false,
    commentsTruncated = truncated && !threadsTruncated && !reviewsTruncated,
    commentsTotalCount = comments.length,
    reviewsTotalCount = reviews.length,
    threadsTotalCount = threads.length,
    ...fields
  } = overrides
  return PullRequestActivity.make({
    headSha: FIXTURE_HEAD_SHA,
    reactions: [],
    permissions: { comment: true, verdicts: ['comment', 'approve', 'request-changes'], requestReviewers: true, approvalCounts: true },
    ...fields,
    comments,
    reviews,
    threads,
    truncated,
    commentsTruncated,
    threadsTruncated,
    reviewsTruncated,
    commentsTotalCount,
    reviewsTotalCount,
    threadsTotalCount,
  })
}

export type TimelineCommitOverrides = Partial<Omit<TimelineCommit, 'committedAt'>> & {
  readonly committedAt?: string
}

export const makeTimelineCommit = (overrides: TimelineCommitOverrides = {}): TimelineCommit => {
  const { committedAt = '2026-12-10T09:00:00Z', ...fields } = overrides
  const {
    id = 'commit-1',
    sha = FIXTURE_HEAD_SHA,
    message = 'Add the commit picker',
    author = { login: 'ada', avatarUrl: '' },
    isMerge = false,
    ...rest
  } = fields
  return TimelineCommit.make({ ...rest, _tag: 'Commit', id, sha, message, author, isMerge, committedAt: DateTime.makeUnsafe(committedAt) })
}

export const makePullRequestTimeline = (overrides: Partial<PullRequestTimeline> = {}): PullRequestTimeline =>
  PullRequestTimeline.make({ events: [], hasEarlier: false, earlierCursor: null, ...overrides })
