import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PATCH_CHARACTERS_LIMIT } from '../../../src/domain/pull-request-files.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall, RestReplay } from '../../support/replaying-github-port.ts'
import { ForgeCommitNotFound, ForgePullRequestNotFound } from '../../../src/server/forge/forge-strategy.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubRestRequest } from '../../../src/server/github/github-port.ts'
import {
  GITHUB_COMMITS_PAGE_SIZE,
  GITHUB_PULL_REQUEST_COMMITS_QUERY,
  gitHubCommitFilesPath,
  toPullRequestCommitFilesPage,
} from '../../../src/server/github/github-pull-request-commits.ts'
import type { GitHubCommitFilesAnswer } from '../../../src/server/github/github-pull-request-commits.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const headSha = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const oldHead = '1111111111111111111111111111111111111111'
const newHead = '2222222222222222222222222222222222222222'
const thirdHead = '3333333333333333333333333333333333333333'
const parentSha = '0123456789abcdef0123456789abcdef01234567'
const secondParentSha = 'fedcba9876543210fedcba9876543210fedcba98'
const askedSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const otherSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const shaAt = (index: number): string => index.toString(16).padStart(40, '0')

const strategyWith = (answer: (call: ReplayedGraphqlCall) => GraphqlReplay, answerRest: (request: GitHubRestRequest) => RestReplay) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer, answerRest })
    const strategy = yield* makeGitHubStrategy(replaying.port)

    return { strategy, replaying }
  })

interface CommitNodeOverrides {
  readonly messageHeadline?: string
  readonly committedDate?: string
  readonly author?: { readonly name: string | null; readonly user: { readonly login: string } | null } | null
  readonly parents?: { readonly totalCount: number }
}

const commitNode = (sha: string, overrides: CommitNodeOverrides = {}) => ({
  oid: sha,
  messageHeadline: `Commit ${sha.slice(0, 7)}`,
  committedDate: '2026-12-10T09:00:00Z',
  author: { name: 'Ada Lovelace', user: { login: 'ada' } },
  parents: { totalCount: 1 },
  ...overrides,
})

const commitsAnswer = (
  nodes: ReadonlyArray<ReturnType<typeof commitNode>>,
  options: { readonly headRefOid?: string; readonly hasPreviousPage?: boolean; readonly startCursor?: string | null } = {},
): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: {
      pullRequest: {
        headRefOid: options.headRefOid ?? headSha,
        commits: {
          pageInfo: { hasPreviousPage: options.hasPreviousPage ?? false, startCursor: options.startCursor ?? null },
          nodes: nodes.map(commit => ({ commit })),
        },
      },
    },
  },
})

const failure = (status: number, refusal?: string): Extract<RestReplay, { readonly _tag: 'Failure' }> => ({
  _tag: 'Failure',
  error: new GitHubRequestFailed({ host, status, message: `answered ${status}`, ...(refusal === undefined ? null : { refusal }) }),
})

type GitHubCommitFile = NonNullable<GitHubCommitFilesAnswer['files']>[number]

interface CommitFileOverrides {
  readonly status?: GitHubCommitFile['status']
  readonly previous_filename?: string
  readonly additions?: number
  readonly deletions?: number
  readonly patch?: string
}

const file = (filename: string, overrides: CommitFileOverrides = {}): GitHubCommitFile => ({
  filename,
  status: 'modified',
  additions: 1,
  deletions: 0,
  ...overrides,
})

const commitAnswer = (
  sha: string,
  options: { readonly files?: ReadonlyArray<GitHubCommitFile> | null; readonly parents?: ReadonlyArray<Readonly<{ sha: string }>> } = {},
) => ({
  sha,
  parents: options.parents ?? [{ sha: parentSha }],
  ...(options.files === undefined ? null : { files: options.files }),
})

const filesOf = (count: number, offset = 0): ReadonlyArray<GitHubCommitFile> => Array.from({ length: count }, (_, index) => file(`f${offset + index}`))

describe('GitHubStrategy.pullRequestCommits', () => {
  it.effect('asks GitHub for the pull request commits and maps their SHA, headline, author, date and merge flag in GitHub order', () =>
    Effect.gen(function* () {
      const first = shaAt(1)
      const second = shaAt(2)
      const third = shaAt(3)
      const answered: GraphqlReplay = commitsAnswer([
        commitNode(first, {
          messageHeadline: 'Add the commit picker',
          committedDate: '2026-12-11T10:00:00Z',
          parents: { totalCount: 2 },
        }),
        commitNode(second, {
          author: { name: 'Grace Hopper', user: null },
          committedDate: '2026-12-10T10:00:00Z',
          parents: { totalCount: 1 },
        }),
        commitNode(third, {
          author: null,
          committedDate: '2026-12-09T10:00:00Z',
          parents: { totalCount: 0 },
        }),
      ])
      const { strategy, replaying } = yield* strategyWith(
        () => answered,
        () => failure(500),
      )

      const commits = yield* strategy.pullRequestCommits(target)

      expect(commits).toEqual({
        headSha,
        commits: [
          {
            sha: first,
            message: 'Add the commit picker',
            author: 'ada',
            committedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z'),
            isMerge: true,
          },
          {
            sha: second,
            message: `Commit ${second.slice(0, 7)}`,
            author: 'Grace Hopper',
            committedAt: DateTime.makeUnsafe('2026-12-10T10:00:00Z'),
            isMerge: false,
          },
          {
            sha: third,
            message: `Commit ${third.slice(0, 7)}`,
            author: null,
            committedAt: DateTime.makeUnsafe('2026-12-09T10:00:00Z'),
            isMerge: false,
          },
        ],
        truncated: false,
      })
      expect(replaying.graphqlCalls()).toEqual([
        {
          operationName: 'PrCockpitPullRequestCommits',
          variables: { owner: 'octo-org', name: 'octo-repo', number: 7, before: null },
        },
      ])
      expect(GITHUB_PULL_REQUEST_COMMITS_QUERY).toContain(`commits(last: ${GITHUB_COMMITS_PAGE_SIZE}, before: $before)`)
      expect(GITHUB_PULL_REQUEST_COMMITS_QUERY).toContain('pageInfo { hasPreviousPage startCursor }')
      expect(GITHUB_PULL_REQUEST_COMMITS_QUERY).toContain('messageHeadline')
      expect(GITHUB_PULL_REQUEST_COMMITS_QUERY).toContain('parents(first: 1) { totalCount }')
    }),
  )

  it.effect('reads older pages behind the newest page and puts each older page in front of it', () =>
    Effect.gen(function* () {
      const newestPage = Array.from({ length: 100 }, (_, index) => commitNode(shaAt(4 + index)))
      const olderPage = Array.from({ length: 4 }, (_, index) => commitNode(shaAt(index)))
      const { strategy, replaying } = yield* strategyWith(
        call =>
          call.variables.before === null
            ? commitsAnswer(newestPage, { hasPreviousPage: true, startCursor: 'cursor-1' })
            : commitsAnswer(olderPage, { hasPreviousPage: false, startCursor: null }),
        () => failure(500),
      )

      const commits = yield* strategy.pullRequestCommits(target)

      expect(commits.commits).toHaveLength(104)
      expect(commits.commits[0]?.sha).toBe(shaAt(0))
      expect(commits.commits.at(-1)?.sha).toBe(shaAt(103))
      expect(commits.truncated).toBe(false)
      expect(replaying.graphqlCalls().map(call => call.variables.before)).toEqual([null, 'cursor-1'])
    }),
  )

  it.effect('stops after three pages and marks the commits truncated when older commits remain', () =>
    Effect.gen(function* () {
      const { strategy, replaying } = yield* strategyWith(
        call => {
          const offset = call.variables.before === null ? 300 : call.variables.before === 'cursor-1' ? 200 : 100
          const startCursor = call.variables.before === null ? 'cursor-1' : call.variables.before === 'cursor-1' ? 'cursor-2' : 'cursor-3'
          return commitsAnswer(
            Array.from({ length: 100 }, (_, index) => commitNode(shaAt(offset + index))),
            {
              hasPreviousPage: true,
              startCursor,
            },
          )
        },
        () => failure(500),
      )

      const commits = yield* strategy.pullRequestCommits(target)

      expect(commits.commits).toHaveLength(300)
      expect(commits.commits[0]?.sha).toBe(shaAt(100))
      expect(commits.commits.at(-1)?.sha).toBe(shaAt(399))
      expect(commits.truncated).toBe(true)
      expect(replaying.graphqlCalls().map(call => call.variables.before)).toEqual([null, 'cursor-1', 'cursor-2'])
    }),
  )

  it.effect('marks the commits truncated when hasPreviousPage comes without a start cursor', () =>
    Effect.gen(function* () {
      const { strategy, replaying } = yield* strategyWith(
        () => commitsAnswer([commitNode(shaAt(1))], { hasPreviousPage: true, startCursor: null }),
        () => failure(500),
      )

      const commits = yield* strategy.pullRequestCommits(target)

      expect(commits).toEqual({
        headSha,
        commits: [
          {
            sha: shaAt(1),
            message: `Commit ${shaAt(1).slice(0, 7)}`,
            author: 'ada',
            committedAt: DateTime.makeUnsafe('2026-12-10T09:00:00Z'),
            isMerge: false,
          },
        ],
        truncated: true,
      })
      expect(replaying.graphqlCalls()).toHaveLength(1)
    }),
  )

  it.effect('accepts an empty list, and treats null nodes or a null node as an unreadable answer', () =>
    Effect.gen(function* () {
      const empty = yield* strategyWith(
        () => commitsAnswer([]),
        () => failure(500),
      )
      const nullNodes: GraphqlReplay = {
        _tag: 'Answer',
        data: {
          repository: {
            pullRequest: {
              headRefOid: headSha,
              commits: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: null },
            },
          },
        },
      }
      const nullNode: GraphqlReplay = {
        _tag: 'Answer',
        data: {
          repository: {
            pullRequest: {
              headRefOid: headSha,
              commits: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [null] },
            },
          },
        },
      }
      const withNullNodes = yield* strategyWith(
        () => nullNodes,
        () => failure(500),
      )
      const withNullNode = yield* strategyWith(
        () => nullNode,
        () => failure(500),
      )

      expect(yield* empty.strategy.pullRequestCommits(target)).toEqual({ headSha, commits: [], truncated: false })
      const nullNodesFailure = yield* Effect.flip(withNullNodes.strategy.pullRequestCommits(target))
      const nullNodeFailure = yield* Effect.flip(withNullNode.strategy.pullRequestCommits(target))
      expect(nullNodesFailure).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(nullNodesFailure.message).toContain('unreadable')
      expect(nullNodeFailure).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(nullNodeFailure.message).toContain('unreadable')
    }),
  )

  it.effect('starts again once when the head moves between two pages', () =>
    Effect.gen(function* () {
      const answers: ReadonlyArray<GraphqlReplay> = [
        commitsAnswer([commitNode(shaAt(1))], { headRefOid: oldHead, hasPreviousPage: true, startCursor: 'cursor-1' }),
        commitsAnswer([commitNode(shaAt(2))], { headRefOid: newHead, hasPreviousPage: false, startCursor: null }),
        commitsAnswer([commitNode(shaAt(2))], { headRefOid: newHead, hasPreviousPage: true, startCursor: 'cursor-1' }),
        commitsAnswer([commitNode(shaAt(3))], { headRefOid: newHead, hasPreviousPage: false, startCursor: null }),
      ]
      let next = 0
      const { strategy, replaying } = yield* strategyWith(
        () => answers[Math.min(next++, answers.length - 1)] ?? commitsAnswer([]),
        () => failure(500),
      )

      const commits = yield* strategy.pullRequestCommits(target)

      expect(commits.headSha).toBe(newHead)
      expect(commits.commits.map(({ sha }) => sha)).toEqual([shaAt(3), shaAt(2)])
      expect(commits.truncated).toBe(false)
      expect(replaying.graphqlCalls().map(call => call.variables.before)).toEqual([null, 'cursor-1', null, 'cursor-1'])
    }),
  )

  it.effect('fails with a forge failure when the head moves again after starting over', () =>
    Effect.gen(function* () {
      const answers: ReadonlyArray<GraphqlReplay> = [
        commitsAnswer([commitNode(shaAt(1))], { headRefOid: oldHead, hasPreviousPage: true, startCursor: 'cursor-1' }),
        commitsAnswer([commitNode(shaAt(2))], { headRefOid: newHead, hasPreviousPage: false, startCursor: null }),
        commitsAnswer([commitNode(shaAt(2))], { headRefOid: newHead, hasPreviousPage: true, startCursor: 'cursor-1' }),
        commitsAnswer([commitNode(shaAt(3))], { headRefOid: thirdHead, hasPreviousPage: false, startCursor: null }),
      ]
      let next = 0
      const { strategy, replaying } = yield* strategyWith(
        () => answers[Math.min(next++, answers.length - 1)] ?? commitsAnswer([]),
        () => failure(500),
      )

      const moved = yield* Effect.flip(strategy.pullRequestCommits(target))

      expect(moved).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(moved.message).toContain('moved the head')
      expect(replaying.graphqlCalls()).toHaveLength(4)
    }),
  )

  it.effect('reports a pull request GitHub does not show as not found', () =>
    Effect.gen(function* () {
      const { strategy } = yield* strategyWith(
        () => ({
          _tag: 'Answer',
          data: { repository: null },
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 7.' }],
        }),
        () => failure(500),
      )

      const missing = yield* Effect.flip(strategy.pullRequestCommits(target))

      expect(missing).toMatchObject({ _tag: 'ForgePullRequestNotFound', pullRequest: target })
      expect(missing.message).toContain('Could not resolve to a PullRequest with the number of 7.')
    }),
  )

  it.effect('reports an unreadable commits answer as a failed request', () =>
    Effect.gen(function* () {
      const { strategy } = yield* strategyWith(
        () => ({
          _tag: 'Answer',
          data: null,
          errors: [{ type: undefined, message: 'Something went wrong' }],
        }),
        () => failure(500),
      )

      const unreadable = yield* Effect.flip(strategy.pullRequestCommits(target))

      expect(unreadable).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(unreadable.message).toContain('Something went wrong')
      expect(unreadable.message).toContain('unreadable')
    }),
  )
})

describe('GitHubStrategy.pullRequestCommitFiles', () => {
  it.effect('asks GitHub for the files of one commit and maps a renamed file and a binary file without a patch', () =>
    Effect.gen(function* () {
      const { strategy, replaying } = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({
          _tag: 'Answer',
          body: commitAnswer(askedSha, {
            files: [
              file('src/new.ts', { status: 'renamed', previous_filename: 'src/old.ts', additions: 0, deletions: 0 }),
              file('logo.png', { status: 'added', additions: 0, deletions: 0 }),
            ],
          }),
        }),
      )

      const commitFiles = yield* strategy.pullRequestCommitFiles(target, askedSha)

      expect(commitFiles).toEqual({
        sha: askedSha,
        parentSha,
        isMerge: false,
        files: [
          { path: 'src/new.ts', previousPath: 'src/old.ts', status: 'renamed', additions: 0, deletions: 0, patch: null },
          { path: 'logo.png', previousPath: null, status: 'added', additions: 0, deletions: 0, patch: null },
        ],
        truncated: false,
      })
      expect(replaying.restCalls()).toEqual([{ method: 'GET', path: `/repos/octo-org/octo-repo/commits/${askedSha}?per_page=100&page=1` }])
      expect(gitHubCommitFilesPath(target, askedSha, 2)).toBe(`/repos/octo-org/octo-repo/commits/${askedSha}?per_page=100&page=2`)
    }),
  )

  it.effect('reads a root commit with no parent and a merge commit compared with its first parent', () =>
    Effect.gen(function* () {
      const root = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({ _tag: 'Answer', body: commitAnswer(askedSha, { parents: [], files: [] }) }),
      )
      const merge = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({
          _tag: 'Answer',
          body: commitAnswer(askedSha, {
            parents: [{ sha: parentSha }, { sha: secondParentSha }],
            files: [file('src/queue.ts', { patch: '@@ -1 +1 @@\n-old\n+new' })],
          }),
        }),
      )

      const rootFiles = yield* root.strategy.pullRequestCommitFiles(target, askedSha)
      const mergeFiles = yield* merge.strategy.pullRequestCommitFiles(target, askedSha)

      expect(rootFiles).toEqual({ sha: askedSha, parentSha: null, isMerge: false, files: [], truncated: false })
      expect(mergeFiles).toEqual({
        sha: askedSha,
        parentSha,
        isMerge: true,
        files: [{ path: 'src/queue.ts', previousPath: null, status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n-old\n+new' }],
        truncated: false,
      })
    }),
  )

  it.effect('accepts a commit without a file list as an empty answer', () =>
    Effect.gen(function* () {
      const absent = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({ _tag: 'Answer', body: commitAnswer(askedSha) }),
      )
      const nulled = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({ _tag: 'Answer', body: commitAnswer(askedSha, { files: null }) }),
      )

      expect(yield* absent.strategy.pullRequestCommitFiles(target, askedSha)).toEqual({
        sha: askedSha,
        parentSha,
        isMerge: false,
        files: [],
        truncated: false,
      })
      expect(yield* nulled.strategy.pullRequestCommitFiles(target, askedSha)).toMatchObject({ files: [], truncated: false })
    }),
  )

  it.effect('reads page after page and says when it stopped at 300 files', () =>
    Effect.gen(function* () {
      const two = yield* strategyWith(
        () => commitsAnswer([]),
        request => ({
          _tag: 'Answer',
          body: commitAnswer(askedSha, { files: request.path.endsWith('&page=1') ? filesOf(100) : filesOf(4, 100) }),
        }),
      )
      const many = yield* strategyWith(
        () => commitsAnswer([]),
        request => ({
          _tag: 'Answer',
          body: commitAnswer(askedSha, {
            files: request.path.endsWith('&page=1') ? filesOf(100) : request.path.endsWith('&page=2') ? filesOf(100, 100) : filesOf(100, 200),
          }),
        }),
      )

      const short = yield* two.strategy.pullRequestCommitFiles(target, askedSha)
      const long = yield* many.strategy.pullRequestCommitFiles(target, askedSha)

      expect([short.files.length, short.truncated, two.replaying.restCalls().length]).toEqual([104, false, 2])
      expect([long.files.length, long.truncated, many.replaying.restCalls().length]).toEqual([300, true, 3])
      expect(many.replaying.restCalls().map(call => call.path)).toEqual([
        `/repos/octo-org/octo-repo/commits/${askedSha}?per_page=100&page=1`,
        `/repos/octo-org/octo-repo/commits/${askedSha}?per_page=100&page=2`,
        `/repos/octo-org/octo-repo/commits/${askedSha}?per_page=100&page=3`,
      ])
    }),
  )

  it.effect('keeps the patch budget across all pages of one commit', () =>
    Effect.gen(function* () {
      const { strategy } = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({
          _tag: 'Answer',
          body: commitAnswer(askedSha, {
            files: [
              file('big.txt', { additions: 1, deletions: 0, patch: 'x'.repeat(PATCH_CHARACTERS_LIMIT) }),
              file('small.txt', { additions: 1, deletions: 0, patch: 'y' }),
            ],
          }),
        }),
      )

      const commitFiles = yield* strategy.pullRequestCommitFiles(target, askedSha)

      expect(commitFiles.files.map(({ path, patch }) => [path, patch])).toEqual([
        ['big.txt', 'x'.repeat(PATCH_CHARACTERS_LIMIT)],
        ['small.txt', null],
      ])
    }),
  )

  it.effect('reads one later page of commit files, refuses page 31, and keeps the patch budget per page', () =>
    Effect.gen(function* () {
      const each = 'x'.repeat(3_000_000)
      const later = yield* strategyWith(
        () => commitsAnswer([]),
        request =>
          request.path.endsWith('&page=4')
            ? { _tag: 'Answer', body: commitAnswer(askedSha, { files: [file('page4.ts', { patch: each })] }) }
            : request.path.endsWith('&page=30')
              ? { _tag: 'Answer', body: commitAnswer(askedSha, { files: filesOf(100, 2900) }) }
              : { _tag: 'Answer', body: commitAnswer(askedSha, { files: filesOf(100) }) },
      )
      const page4 = yield* later.strategy.pullRequestCommitFiles(target, askedSha, { page: 4 })
      expect(page4).toEqual({
        sha: askedSha,
        parentSha,
        isMerge: false,
        files: [expect.objectContaining({ path: 'page4.ts', patch: each })],
        truncated: false,
      })
      expect(later.replaying.restCalls().map(call => call.path)).toEqual([`/repos/octo-org/octo-repo/commits/${askedSha}?per_page=100&page=4`])

      const page30 = yield* later.strategy.pullRequestCommitFiles(target, askedSha, { page: 30 })
      expect([page30.files.length, page30.truncated]).toEqual([100, true])
      const refused = yield* Effect.flip(later.strategy.pullRequestCommitFiles(target, askedSha, { page: 31 }))
      expect(refused).toMatchObject({ _tag: 'ForgeRequestFailed' })
      expect(refused.message).toContain('outside 1 to 30')

      const across = yield* strategyWith(
        () => commitsAnswer([]),
        request =>
          request.path.endsWith('&page=1')
            ? {
                _tag: 'Answer',
                body: commitAnswer(askedSha, {
                  files: [
                    file('one.txt', { patch: each }),
                    file('rest.txt', { patch: 'x'.repeat(PATCH_CHARACTERS_LIMIT - each.length + 1) }),
                    ...filesOf(98, 2),
                  ],
                }),
              }
            : { _tag: 'Answer', body: commitAnswer(askedSha, { files: [file('page2.txt', { patch: each })] }) },
      )
      const first = yield* across.strategy.pullRequestCommitFiles(target, askedSha)
      expect(first.files.slice(0, 2).map(({ path, patch }) => [path, patch === null ? null : patch.length])).toEqual([
        ['one.txt', 3_000_000],
        ['rest.txt', null],
      ])
      expect(first.files.at(-1)).toMatchObject({ path: 'page2.txt', patch: each })
      const gated = yield* strategyWith(
        () => commitsAnswer([]),
        request =>
          request.path.endsWith('&page=1')
            ? { _tag: 'Answer', body: commitAnswer(askedSha, { files: filesOf(100) }) }
            : {
                _tag: 'Answer',
                body: commitAnswer(askedSha, {
                  files: [file('over.txt', { patch: 'y'.repeat(3_000_000) }), file('over2.txt', { patch: 'y'.repeat(3_000_000) })],
                }),
              },
      )
      const laterPage = yield* gated.strategy.pullRequestCommitFiles(target, askedSha, { page: 2 })
      expect(laterPage.files.map(({ path, patch }) => [path, patch === null ? null : patch.length])).toEqual([
        ['over.txt', 3_000_000],
        ['over2.txt', null],
      ])
    }),
  )

  it.effect('refuses a commit answer whose SHA is not the one asked, on the first page or a later one', () =>
    Effect.gen(function* () {
      const first = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({ _tag: 'Answer', body: commitAnswer(otherSha, { files: [file('src/queue.ts')] }) }),
      )
      const later = yield* strategyWith(
        () => commitsAnswer([]),
        request => ({
          _tag: 'Answer',
          body: request.path.endsWith('&page=1') ? commitAnswer(askedSha, { files: filesOf(100) }) : commitAnswer(otherSha, { files: [] }),
        }),
      )

      const mismatched = yield* Effect.flip(first.strategy.pullRequestCommitFiles(target, askedSha))
      const laterMismatch = yield* Effect.flip(later.strategy.pullRequestCommitFiles(target, askedSha))

      expect(mismatched).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(mismatched.message).toContain('unreadable')
      expect(mismatched.message).toContain(otherSha)
      expect(laterMismatch).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(later.replaying.restCalls()).toHaveLength(2)
    }),
  )

  it.effect('answers 404 as no pull request, 422 saying no commit found as a missing commit, and any other 422 as a failed request', () =>
    Effect.gen(function* () {
      const gone404 = yield* strategyWith(
        () => commitsAnswer([]),
        () => failure(404),
      )
      const gone422 = yield* strategyWith(
        () => commitsAnswer([]),
        () => failure(422, `No commit found for SHA: ${askedSha}`),
      )
      const tooLarge = yield* strategyWith(
        () => commitsAnswer([]),
        () => failure(422, 'The diff is too large'),
      )
      const tooSlow = yield* strategyWith(
        () => commitsAnswer([]),
        () => failure(422, 'The diff took too long to compute'),
      )

      const missing404 = yield* Effect.flip(gone404.strategy.pullRequestCommitFiles(target, askedSha))
      const missing422 = yield* Effect.flip(gone422.strategy.pullRequestCommitFiles(target, askedSha))
      const large = yield* Effect.flip(tooLarge.strategy.pullRequestCommitFiles(target, askedSha))
      const slow = yield* Effect.flip(tooSlow.strategy.pullRequestCommitFiles(target, askedSha))

      expect(missing404).toMatchObject({ _tag: 'ForgePullRequestNotFound', pullRequest: target })
      expect(missing404).toBeInstanceOf(ForgePullRequestNotFound)
      expect(missing404.message).toBe('GitHub shows no pull request github.com/octo-org/octo-repo#7')
      expect(gone404.replaying.restCalls()).toHaveLength(1)
      expect(missing422).toMatchObject({ _tag: 'ForgeCommitNotFound', pullRequest: target, sha: askedSha })
      expect(missing422).toBeInstanceOf(ForgeCommitNotFound)
      expect(missing422.message).toContain('no longer shows')
      expect(large).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(large.message).toBe('answered 422')
      expect(slow).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect([tooLarge.replaying.restCalls().length, tooSlow.replaying.restCalls().length]).toEqual([1, 1])
    }),
  )

  it.effect('reads again once on a timeout, and reports a repeated timeout as a failed request', () =>
    Effect.gen(function* () {
      const answers: ReadonlyArray<RestReplay> = [failure(502), { _tag: 'Answer', body: commitAnswer(askedSha, { files: [] }) }]
      let index = 0
      const slow = yield* strategyWith(
        () => commitsAnswer([]),
        () => answers[Math.min(index++, answers.length - 1)] ?? failure(500),
      )
      const broken = yield* strategyWith(
        () => commitsAnswer([]),
        () => failure(502),
      )

      expect(yield* slow.strategy.pullRequestCommitFiles(target, askedSha)).toEqual({
        sha: askedSha,
        parentSha,
        isMerge: false,
        files: [],
        truncated: false,
      })
      expect(slow.replaying.restCalls()).toHaveLength(2)
      const failed = yield* Effect.flip(broken.strategy.pullRequestCommitFiles(target, askedSha))
      expect(failed).toMatchObject({ _tag: 'ForgeRequestFailed', message: 'answered 502' })
      expect(broken.replaying.restCalls()).toHaveLength(2)
    }),
  )

  it.effect('reports an unreadable commit files answer as a failed request', () =>
    Effect.gen(function* () {
      const { strategy } = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({ _tag: 'Answer', body: { sha: askedSha } }),
      )

      const unreadable = yield* Effect.flip(strategy.pullRequestCommitFiles(target, askedSha))

      expect(unreadable).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(unreadable.message).toContain('unreadable')
    }),
  )

  it.effect('asks a signed-out viewer to sign in, and refuses an answer whose SHA does not match in its pure mapping', () =>
    Effect.gen(function* () {
      const signedOut = yield* strategyWith(
        () => commitsAnswer([]),
        () => ({
          _tag: 'Failure',
          error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'GitHub CLI not signed in' }),
        }),
      )

      const failureSignedOut = yield* Effect.flip(signedOut.strategy.pullRequestCommitFiles(target, askedSha))

      expect(failureSignedOut).toMatchObject({ _tag: 'ForgeSignInRequired', reason: 'signed-out' })
      expect(toPullRequestCommitFilesPage(commitAnswer(askedSha, { files: [] }), askedSha)).toMatchObject({ sha: askedSha })
      expect(toPullRequestCommitFilesPage(commitAnswer(otherSha, { files: [file('src/queue.ts')] }), askedSha)).toBeNull()
    }),
  )
})
