import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay } from '../../support/replaying-github-port.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { GITHUB_PULL_REQUEST_DETAIL_QUERY } from '../../../src/server/github/github-pull-request-detail.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)

const review = (state: string, login: string, commit: string | null) => ({ state, author: { login }, commit: commit === null ? null : { oid: commit } })

const detailNode = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  number: 7,
  title: 'Add the merge queue',
  url: 'https://github.com/octo-org/octo-repo/pull/7',
  state: 'OPEN',
  isDraft: false,
  body: '## Summary\n- Queue merges.\n\nFixes #6.',
  createdAt: '2026-12-10T09:00:00Z',
  updatedAt: '2026-12-12T15:30:00Z',
  mergedAt: null,
  closedAt: null,
  additions: 120,
  deletions: 8,
  changedFiles: 5,
  headRefName: 'merge-queue',
  baseRefName: 'main',
  headRefOid: 'df52a2691ec8df8e545c0762920b09795c74d3d2',
  isCrossRepository: true,
  headRepositoryOwner: { login: 'grace' },
  headRepository: { nameWithOwner: 'grace/octo-repo', viewerPermission: 'WRITE' },
  headRef: { name: 'merge-queue' },
  autoMergeRequest: null,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'BLOCKED',
  reviewDecision: 'REVIEW_REQUIRED',
  viewerCanUpdate: true,
  viewerCanClose: true,
  viewerCanReopen: true,
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  repository: { name: 'octo-repo', owner: { login: 'octo-org' } },
  labels: { nodes: [{ name: 'feature', color: 'a2eeef' }] },
  latestReviews: {
    nodes: [
      review('COMMENTED', 'ada', 'head'),
      review('CHANGES_REQUESTED', 'linus', 'older'),
      review('COMMENTED', 'copilot-pull-request-reviewer', 'older'),
      review('DISMISSED', 'barbara', 'head'),
      review('APPROVED', 'margaret', null),
      { state: 'COMMENTED', author: null, commit: null },
    ],
  },
  latestOpinionatedReviews: {
    nodes: [review('APPROVED', 'ada', 'older'), review('CHANGES_REQUESTED', 'linus', 'older'), review('APPROVED', 'margaret', null)],
  },
  reviewRequests: {
    nodes: [
      { requestedReviewer: { __typename: 'User', login: 'linus' } },
      { requestedReviewer: { __typename: 'Team', slug: 'reviewers', organization: { login: 'octo-org' } } },
      { requestedReviewer: null },
    ],
  },
  comments: { totalCount: 2 },
  commits: { totalCount: 3, nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
  ...overrides,
})

const repositoryAnswer = (pullRequest: typeof Schema.Json.Type, repository: Readonly<Record<string, Schema.Json>> = {}) =>
  ({
    _tag: 'Answer',
    data: {
      repository: {
        mergeCommitAllowed: false,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: 'SQUASH',
        viewerPermission: 'WRITE',
        autoMergeAllowed: true,
        ...repository,
        pullRequest,
      },
    },
  }) satisfies GraphqlReplay

const detailWith = (answer: GraphqlReplay, viewer: string | GitHubAuthUnavailable = 'ada') =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer, answer: () => answer })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const detail = yield* strategy.pullRequestDetail(target)

    return { detail, calls: replaying.graphqlCalls() }
  })

const permissionsOf = (viewerPermission: string, flags: Readonly<Record<string, Schema.Json>>) =>
  detailWith(repositoryAnswer(detailNode({ ...flags, headRepository: { nameWithOwner: 'grace/octo-repo', viewerPermission } }), { viewerPermission })).pipe(
    Effect.map(({ detail }) => detail.merge.viewerPermissions),
  )

const mayLabel = (permission: string) =>
  detailWith(repositoryAnswer(detailNode(), { viewerPermission: permission })).pipe(Effect.map(({ detail }) => detail.viewerMayLabel))

describe('GitHubStrategy.pullRequestDetail', () => {
  it.effect('asks GitHub for one pull request by owner, name and number', () =>
    Effect.gen(function* () {
      const { calls } = yield* detailWith(repositoryAnswer(detailNode()))

      expect(calls).toEqual([{ operationName: 'PrCockpitPullRequestDetail', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } }])
      expect(GITHUB_PULL_REQUEST_DETAIL_QUERY).toContain('labels(first: 100)')
    }),
  )

  it.effect('maps the answer onto a forge-neutral detail: the list entry, the description, counts, head commit and branches', () =>
    Effect.gen(function* () {
      const { detail } = yield* detailWith(repositoryAnswer(detailNode()))

      expect({
        ...detail,
        createdAt: detail.createdAt.epochMilliseconds,
        updatedAt: detail.updatedAt.epochMilliseconds,
        reviewers: detail.reviewers.length,
      }).toEqual({
        repository: { host: 'github.com', owner: 'octo-org', name: 'octo-repo' },
        number: 7,
        title: 'Add the merge queue',
        url: 'https://github.com/octo-org/octo-repo/pull/7',
        state: 'open',
        isDraft: false,
        author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
        headBranch: 'merge-queue',
        baseBranch: 'main',
        labels: [{ name: 'feature', color: 'a2eeef' }],
        checksState: 'pending',
        reviewDecision: 'review-required',
        mergeability: 'mergeable',
        changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
        createdAt: Date.parse('2026-12-10T09:00:00Z'),
        updatedAt: Date.parse('2026-12-12T15:30:00Z'),
        involvement: 'other',
        body: '## Summary\n- Queue merges.\n\nFixes #6.',
        viewerMayEdit: true,
        reviewers: 5,
        commentCount: 2,
        commitCount: 3,
        headSha: 'df52a2691ec8df8e545c0762920b09795c74d3d2',
        isCrossRepository: true,
        headRepositoryOwner: 'grace',
        mergedAt: null,
        closedAt: null,
        merge: {
          status: 'blocked',
          allowedMergeMethods: ['squash', 'rebase'],
          defaultMergeMethod: 'squash',
          viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'],
          autoMergeAllowed: true,
        },
        viewerMayLabel: true,
        autoMerge: null,
        headRepository: 'grace/octo-repo',
        headBranchExists: true,
      })
    }),
  )

  it.effect('says the viewer may edit only when GitHub lets them update the pull request', () =>
    Effect.gen(function* () {
      const editable = yield* detailWith(repositoryAnswer(detailNode({ viewerCanUpdate: true })))
      const readOnly = yield* detailWith(repositoryAnswer(detailNode({ viewerCanUpdate: false })))

      expect([editable.detail.viewerMayEdit, readOnly.detail.viewerMayEdit]).toEqual([true, false])
    }),
  )

  it.effect('lists each reviewer once: a request over an older review, a verdict over a later comment, no dismissed verdict, each with its commit', () =>
    Effect.gen(function* () {
      const { detail } = yield* detailWith(repositoryAnswer(detailNode()))

      expect(detail.reviewers).toEqual([
        { login: 'linus', kind: 'person', state: 'pending-request', commitSha: null },
        { login: 'octo-org/reviewers', kind: 'team', state: 'pending-request', commitSha: null },
        { login: 'ada', kind: 'person', state: 'approved', commitSha: 'older' },
        { login: 'margaret', kind: 'person', state: 'approved', commitSha: null },
        { login: 'copilot-pull-request-reviewer', kind: 'person', state: 'commented', commitSha: 'older' },
      ])
    }),
  )

  it.effect('leaves the author out of the reviewers when GitHub records their own review, whatever the case', () =>
    Effect.gen(function* () {
      const { detail } = yield* detailWith(
        repositoryAnswer(
          detailNode({
            author: { login: 'Grace', avatarUrl: 'https://avatars.example/grace' },
            reviewRequests: { nodes: [] },
            latestOpinionatedReviews: { nodes: [review('CHANGES_REQUESTED', 'GRACE', 'head')] },
            latestReviews: { nodes: [review('COMMENTED', 'grace', 'head'), review('COMMENTED', 'ada', 'head')] },
          }),
        ),
      )

      expect(detail.reviewers).toEqual([{ login: 'ada', kind: 'person', state: 'commented', commitSha: 'head' }])
    }),
  )

  it.effect('reads a merged pull request: its dates, an unknown merge status, and no head repository once the fork is deleted', () =>
    Effect.gen(function* () {
      const { detail } = yield* detailWith(
        repositoryAnswer(
          detailNode({
            state: 'MERGED',
            mergedAt: '2026-12-11T16:11:48Z',
            closedAt: '2026-12-11T16:11:48Z',
            mergeable: 'UNKNOWN',
            mergeStateStatus: 'UNKNOWN',
            headRepositoryOwner: null,
            headRepository: null,
            headRef: null,
            reviewDecision: null,
            latestReviews: { nodes: [] },
            latestOpinionatedReviews: { nodes: [] },
            reviewRequests: { nodes: [] },
          }),
        ),
      )

      expect(detail.state).toBe('merged')
      expect(detail.mergedAt?.epochMilliseconds).toBe(Date.parse('2026-12-11T16:11:48Z'))
      expect(detail.closedAt?.epochMilliseconds).toBe(Date.parse('2026-12-11T16:11:48Z'))
      expect(detail.headRepositoryOwner).toBeNull()
      expect(detail.headRepository).toBeNull()
      expect(detail.headBranchExists).toBe(false)
      expect(detail.reviewers).toEqual([])
      expect(detail.merge.status).toBe('unknown')
      expect(detail.reviewDecision).toBe('none')
    }),
  )

  it.effect("maps GitHub's merge states, conflicts included, and the repository's merge methods", () =>
    Effect.gen(function* () {
      const statusOf = (mergeStateStatus: string, mergeable = 'MERGEABLE') =>
        detailWith(repositoryAnswer(detailNode({ mergeStateStatus, mergeable }))).pipe(Effect.map(({ detail }) => [detail.merge.status, detail.mergeability]))

      expect(yield* statusOf('CLEAN')).toEqual(['clean', 'mergeable'])
      expect(yield* statusOf('HAS_HOOKS')).toEqual(['clean', 'mergeable'])
      expect(yield* statusOf('BEHIND')).toEqual(['behind', 'mergeable'])
      expect(yield* statusOf('UNSTABLE')).toEqual(['unstable', 'mergeable'])
      expect(yield* statusOf('DIRTY', 'CONFLICTING')).toEqual(['conflicting', 'conflicting'])
      expect(yield* statusOf('DRAFT')).toEqual(['draft', 'mergeable'])

      const { detail } = yield* detailWith(
        repositoryAnswer(detailNode(), { mergeCommitAllowed: true, squashMergeAllowed: false, rebaseMergeAllowed: false, viewerDefaultMergeMethod: 'MERGE' }),
      )
      expect(detail.merge.allowedMergeMethods).toEqual(['merge'])
      expect(detail.merge.defaultMergeMethod).toBe('merge')
    }),
  )

  it.effect("tells what the viewer may do from GitHub's permissions: merge with write access, the rest from the pull request's own flags", () =>
    Effect.gen(function* () {
      expect(yield* permissionsOf('READ', { viewerCanUpdate: false, viewerCanClose: false, viewerCanReopen: false })).toEqual([])
      expect(yield* permissionsOf('TRIAGE', { viewerCanUpdate: false, viewerCanClose: true, viewerCanReopen: true })).toEqual(['close', 'reopen'])
      expect(yield* permissionsOf('READ', { viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: false })).toEqual(['ready', 'close'])
      expect(yield* permissionsOf('MAINTAIN', { viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: true })).toEqual([
        'merge',
        'ready',
        'close',
        'reopen',
        'enable-auto-merge',
        'disable-auto-merge',
        'delete-branch',
        'revert',
      ])
      expect(yield* permissionsOf('ADMIN', { viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: true })).toContain('merge')
    }),
  )

  it.effect('lets the viewer change labels with triage or write access, and not with read access', () =>
    Effect.gen(function* () {
      expect(yield* mayLabel('READ')).toBe(false)
      expect(yield* mayLabel('TRIAGE')).toBe(true)
      expect(yield* mayLabel('WRITE')).toBe(true)
      expect(yield* mayLabel('MAINTAIN')).toBe(true)
      expect(yield* mayLabel('ADMIN')).toBe(true)
    }),
  )

  it.effect("tells the viewer's involvement as the list does", () =>
    Effect.gen(function* () {
      const authored = yield* detailWith(repositoryAnswer(detailNode({ author: { login: 'Ada', avatarUrl: '' } })))
      const asked = yield* detailWith(
        repositoryAnswer(detailNode({ reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'ada' } }] } })),
      )

      expect(authored.detail.involvement).toBe('authored')
      expect(asked.detail.involvement).toBe('review-requested')
    }),
  )

  it.effect('reports a pull request or a repository GitHub does not show the viewer as not found', () =>
    Effect.gen(function* () {
      const missingNumber = yield* Effect.flip(
        detailWith({
          ...repositoryAnswer(null),
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 7.' }],
        }),
      )
      const missingRepository = yield* Effect.flip(
        detailWith({
          _tag: 'Answer',
          data: { repository: null },
          errors: [{ type: 'NOT_FOUND', message: "Could not resolve to a Repository with the name 'octo-org/octo-repo'." }],
        }),
      )

      expect(missingNumber).toMatchObject({ _tag: 'ForgePullRequestNotFound', pullRequest: target })
      expect(missingNumber.message).toContain('Could not resolve to a PullRequest with the number of 7.')
      expect(missingRepository).toMatchObject({ _tag: 'ForgePullRequestNotFound', pullRequest: target })
    }),
  )

  it.effect('reads auto-merge, the head repository and whether the head branch still exists', () =>
    Effect.gen(function* () {
      const { detail } = yield* detailWith(
        repositoryAnswer(
          detailNode({
            autoMergeRequest: { mergeMethod: 'SQUASH' },
            headRepository: { nameWithOwner: 'grace/octo-repo', viewerPermission: 'READ' },
            headRef: null,
          }),
          { autoMergeAllowed: false },
        ),
      )

      expect(detail.autoMerge).toEqual({ method: 'squash' })
      expect(detail.merge.autoMergeAllowed).toBe(false)
      expect(detail.headRepository).toBe('grace/octo-repo')
      expect(detail.headBranchExists).toBe(false)
      expect(detail.merge.viewerPermissions).toEqual(['merge', 'ready', 'close', 'reopen', 'disable-auto-merge', 'revert'])
    }),
  )

  it.effect('maps each GitHub auto-merge method and reads the head repository and ref for the source branch', () =>
    Effect.gen(function* () {
      const { detail } = yield* detailWith(repositoryAnswer(detailNode({ autoMergeRequest: { mergeMethod: 'REBASE' } })))

      expect(detail.autoMerge).toEqual({ method: 'rebase' })
      expect(detail.headRepository).toBe('grace/octo-repo')
      expect(detail.headBranchExists).toBe(true)
      expect(detail.merge.viewerPermissions).toContain('enable-auto-merge')
      expect(detail.merge.viewerPermissions).toContain('delete-branch')
    }),
  )

  it.effect('asks the viewer to sign in, and reports an unreadable answer or a failed request as a failed request', () =>
    Effect.gen(function* () {
      const signedOut = yield* Effect.flip(
        detailWith(repositoryAnswer(detailNode()), new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'GitHub CLI not signed in' })),
      )
      const unreadable = yield* Effect.flip(detailWith({ _tag: 'Answer', data: null, errors: [{ message: 'Something went wrong', type: undefined }] }))
      const failed = yield* Effect.flip(
        detailWith({ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 403, message: 'GitHub request failed: graphql answered 403' }) }),
      )

      expect(signedOut).toMatchObject({ _tag: 'ForgeSignInRequired', reason: 'signed-out', hint: 'Run `gh auth login --hostname github.com`.' })
      expect(unreadable).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(unreadable.message).toContain('Something went wrong')
      expect(failed).toMatchObject({ _tag: 'ForgeRequestFailed', message: 'GitHub request failed: graphql answered 403' })
    }),
  )
})
