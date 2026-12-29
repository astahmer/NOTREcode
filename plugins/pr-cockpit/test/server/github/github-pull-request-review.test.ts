import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Schema } from 'effect'
import type { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, RestReplay } from '../../support/replaying-github-port.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { GITHUB_PULL_REQUEST_ACTIVITY_QUERY } from '../../../src/server/github/github-pull-request-activity.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const head = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const nodeId = 'PR_kwDOAbCdEf5xYz12'
const lastPage = { hasNextPage: false, endCursor: null }

type JsonObject = Readonly<Record<string, Schema.Json>>

const remark = (id: string, overrides: JsonObject = {}) => ({
  id,
  body: `Body of ${id}`,
  createdAt: '2026-12-13T10:00:00Z',
  lastEditedAt: null,
  url: `https://github.com/octo-org/octo-repo/pull/7#${id}`,
  isMinimized: false,
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  reactionGroups: [],
  ...overrides,
})

const comment = (id: string, overrides: JsonObject = {}) => ({ ...remark(id), viewerDidAuthor: false, viewerCanUpdate: true, ...overrides })

const threadComment = (id: string, overrides: JsonObject = {}) => ({ ...comment(id), state: 'SUBMITTED', ...overrides })

const thread = (id: string, overrides: JsonObject = {}) => ({
  id,
  path: 'src/queue.ts',
  diffSide: 'RIGHT',
  line: 12,
  startLine: null,
  isResolved: false,
  isOutdated: false,
  viewerCanReply: true,
  viewerCanResolve: true,
  viewerCanUnresolve: false,
  firstComment: { nodes: [{ diffHunk: '@@ -10,2 +10,3 @@\n+const open = true' }] },
  comments: { pageInfo: lastPage, nodes: [threadComment(`${id}-1`)] },
  ...overrides,
})

const standing = (overrides: JsonObject = {}) => ({ id: nodeId, headRefOid: head, locked: false, viewerDidAuthor: false, ...overrides })

const repositoryAnswer = (pullRequest: JsonObject | null, repository: JsonObject = {}, rest: JsonObject = {}): GraphqlReplay => ({
  _tag: 'Answer',
  data: { repository: { viewerPermission: 'WRITE', isArchived: false, ...repository, pullRequest }, ...rest },
})

const activityAnswer = (pullRequest: JsonObject, repository: JsonObject = {}) =>
  repositoryAnswer({ ...standing(), reactionGroups: [], ...pullRequest }, repository)

const replaying = (answers: ReadonlyArray<GraphqlReplay>, rest?: RestReplay) =>
  Effect.gen(function* () {
    let next = 0
    const port = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: call => {
        const answer = answers[next]
        next += 1
        return answer ?? { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 400, message: `One call too many: ${call.operationName}` }) }
      },
      ...(rest === undefined ? null : { answerRest: () => rest }),
    })
    return { strategy: yield* makeGitHubStrategy(port.port), port }
  })

const permissionsOf = (pullRequest: JsonObject, repository: JsonObject) =>
  Effect.gen(function* () {
    const { strategy } = yield* replaying([activityAnswer(pullRequest, repository)])

    return (yield* strategy.pullRequestActivity(target)).activity.permissions
  })

const laterCommentsOf = (threadPullRequestId: string): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: { pullRequest: { id: nodeId } },
    node: { threadPullRequest: { id: threadPullRequestId }, comments: { pageInfo: lastPage, nodes: [threadComment('later')] } },
  },
})

const person = (login: string) => ({ login, name: null, avatarUrl: `https://avatars.example/${login}` })

const runWrite = (write: PullRequestReviewWrite, answers: ReadonlyArray<GraphqlReplay>, rest?: RestReplay) =>
  Effect.gen(function* () {
    const { strategy, port } = yield* replaying(answers, rest)
    const result = yield* Effect.result(strategy.runReviewWrite(target, write))

    return { outcome: result._tag === 'Success' ? result.success : result.failure, calls: port.graphqlCalls(), restCalls: port.restCalls() }
  })

const threadPageOf = (index: number, more: boolean) =>
  activityAnswer({
    comments: { totalCount: 0, pageInfo: lastPage, nodes: [] },
    reviews: { totalCount: 0, pageInfo: lastPage, nodes: [] },
    reviewThreads: {
      totalCount: 10,
      pageInfo: more ? { hasNextPage: true, endCursor: `t${index}` } : lastPage,
      nodes: [thread(`t${index}`)],
    },
  })

const threadPagesOf = (headSha: string, index: number, more: boolean, totalCount: number) =>
  activityAnswer({
    headRefOid: headSha,
    comments: { totalCount: 0, pageInfo: lastPage, nodes: [] },
    reviews: { totalCount: 0, pageInfo: lastPage, nodes: [] },
    reviewThreads: {
      totalCount,
      pageInfo: more ? { hasNextPage: true, endCursor: `t${index}` } : lastPage,
      nodes: [thread(`t${index}`)],
    },
  })

const accepted = (field: string): GraphqlReplay => ({ _tag: 'Answer', data: { [field]: { any: true } } })

describe('GitHubStrategy.pullRequestActivity', () => {
  it.effect('reads comments, submitted reviews, threads with their place in the diff, and reactions', () =>
    Effect.gen(function* () {
      const { strategy } = yield* replaying([
        activityAnswer({
          reactionGroups: [
            { content: 'ROCKET', viewerHasReacted: true, reactors: { totalCount: 2 } },
            { content: 'EYES', viewerHasReacted: false, reactors: { totalCount: 0 } },
          ],
          comments: { pageInfo: lastPage, nodes: [comment('own', { viewerDidAuthor: true }), comment('hidden', { isMinimized: true, author: null })] },
          reviews: {
            pageInfo: lastPage,
            nodes: [
              { ...remark('approval'), state: 'APPROVED', submittedAt: '2026-12-13T12:00:00Z', commit: { oid: head }, viewerDidAuthor: true },
              { ...remark('gone'), state: 'CHANGES_REQUESTED', submittedAt: '2026-12-13T12:00:00Z', commit: null, viewerDidAuthor: false },
              { ...remark('unsent'), state: 'PENDING', submittedAt: null, commit: { oid: head }, viewerDidAuthor: true },
            ],
          },
          reviewThreads: {
            pageInfo: lastPage,
            nodes: [
              thread('t1', { diffSide: 'LEFT', startLine: 10, isResolved: true }),
              thread('t-range', { diffSide: 'RIGHT', line: 18, startLine: 12, startDiffSide: 'LEFT' }),
              thread('unsent', { comments: { pageInfo: lastPage, nodes: [threadComment('draft', { state: 'PENDING' })] } }),
            ],
          },
        }),
      ])

      const activity = (yield* strategy.pullRequestActivity(target)).activity

      expect(activity.headSha).toBe(head)
      expect(activity.truncated).toBe(false)
      expect(activity.threadsTruncated).toBe(false)
      expect(activity.reviewsTruncated).toBe(false)
      expect(activity.reactions).toEqual([{ content: 'rocket', count: 2, viewerHasReacted: true }])
      expect(activity.comments.map(({ id, isHidden, viewerCanEdit, author }) => [id, isHidden, viewerCanEdit, author?.login ?? null])).toEqual([
        ['own', false, true, 'grace'],
        ['hidden', true, false, null],
      ])
      expect(activity.reviews.map(({ id, state, commitSha, viewerDidAuthor }) => [id, state, commitSha, viewerDidAuthor])).toEqual([
        ['approval', 'approved', head, true],
        ['gone', 'changes-requested', null, false],
      ])
      expect(activity.threads).toMatchObject([
        { id: 't1', path: 'src/queue.ts', side: 'old', line: 12, startLine: 10, isResolved: true, viewerCanToggleResolved: false },
        { id: 't-range', side: 'new', line: 18, startLine: 12, startSide: 'old' },
      ])
      expect(activity.threads[0]?.startSide).toBeUndefined()
      expect(GITHUB_PULL_REQUEST_ACTIVITY_QUERY).toContain('startDiffSide')
    }),
  )

  it.effect('asks GitHub for the author type and gives isApp to a Bot author only', () =>
    Effect.gen(function* () {
      expect(GITHUB_PULL_REQUEST_ACTIVITY_QUERY).toContain('author { __typename login avatarUrl }')
      const { strategy } = yield* replaying([
        activityAnswer({
          comments: {
            pageInfo: lastPage,
            nodes: [
              comment('bot-note', { author: { __typename: 'Bot', login: 'dependabot', avatarUrl: 'https://avatars.example/dependabot' } }),
              comment('person-note', { author: { __typename: 'User', login: 'grace', avatarUrl: 'https://avatars.example/grace' } }),
              comment('old-answer', { author: { login: 'ada', avatarUrl: 'https://avatars.example/ada' } }),
            ],
          },
          reviews: {
            pageInfo: lastPage,
            nodes: [
              {
                ...remark('bot-review', { author: { __typename: 'Bot', login: 'review-bot', avatarUrl: '' } }),
                state: 'APPROVED',
                submittedAt: '2026-12-13T12:00:00Z',
                commit: { oid: head },
                viewerDidAuthor: false,
              },
            ],
          },
          reviewThreads: {
            pageInfo: lastPage,
            nodes: [
              thread('t1', {
                comments: {
                  pageInfo: lastPage,
                  nodes: [threadComment('bot-thread-note', { author: { __typename: 'Bot', login: 'style-bot', avatarUrl: '' } })],
                },
              }),
            ],
          },
        }),
      ])
      const activity = (yield* strategy.pullRequestActivity(target)).activity
      expect(activity.comments.map(({ id, author }) => [id, author?.isApp ?? null])).toEqual([
        ['bot-note', true],
        ['person-note', null],
        ['old-answer', null],
      ])
      expect(activity.reviews[0]?.author?.isApp).toBe(true)
      expect(activity.threads[0]?.comments[0]?.author?.isApp).toBe(true)
    }),
  )

  it.effect('asks GitHub for viewerDidAuthor on reviews and maps it into the activity', () =>
    Effect.gen(function* () {
      const reviews = GITHUB_PULL_REQUEST_ACTIVITY_QUERY.slice(
        GITHUB_PULL_REQUEST_ACTIVITY_QUERY.indexOf('reviews(first: 100'),
        GITHUB_PULL_REQUEST_ACTIVITY_QUERY.indexOf('reviewThreads'),
      )
      expect(reviews).toContain('viewerDidAuthor')
      const { strategy } = yield* replaying([
        activityAnswer({
          reviews: {
            pageInfo: lastPage,
            nodes: [{ ...remark('mine'), state: 'APPROVED', submittedAt: '2026-12-13T12:00:00Z', commit: { oid: head }, viewerDidAuthor: true }],
          },
        }),
      ])
      const activity = (yield* strategy.pullRequestActivity(target)).activity
      expect(activity.reviews).toMatchObject([{ id: 'mine', viewerDidAuthor: true }])
    }),
  )

  it.effect('asks again only for the lists that hold more, and joins their pages', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* replaying([
        activityAnswer({
          comments: { pageInfo: lastPage, nodes: [comment('c1')] },
          reviews: { pageInfo: lastPage, nodes: [] },
          reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 'after-t1' }, nodes: [thread('t1')] },
        }),
        activityAnswer({ reviewThreads: { pageInfo: lastPage, nodes: [thread('t2')] } }),
      ])

      const activity = (yield* strategy.pullRequestActivity(target)).activity

      expect(activity.comments.map(({ id }) => id)).toEqual(['c1'])
      expect(activity.threads.map(({ id }) => id)).toEqual(['t1', 't2'])
      expect(port.graphqlCalls()[1]?.variables).toMatchObject({ withComments: false, withReviews: false, withThreads: true, threadsAfter: 'after-t1' })
    }),
  )

  it.effect('stops after its page limit and says there is more', () =>
    Effect.gen(function* () {
      const page = activityAnswer({ comments: { pageInfo: { hasNextPage: true, endCursor: 'more' }, nodes: [comment('c')] } })
      const { strategy, port } = yield* replaying([page, page, page, page, page])

      const activity = (yield* strategy.pullRequestActivity(target)).activity

      expect(activity.truncated).toBe(true)
      expect(activity.threadsTruncated).toBe(false)
      expect(activity.reviewsTruncated).toBe(false)
      expect(port.graphqlCalls()).toHaveLength(5)
    }),
  )

  it.effect('says the reviews are cut when a review is left at its page limit', () =>
    Effect.gen(function* () {
      const page = activityAnswer({ reviews: { pageInfo: { hasNextPage: true, endCursor: 'more-reviews' }, nodes: [] } })
      const { strategy, port } = yield* replaying([page, page, page, page, page])

      const activity = (yield* strategy.pullRequestActivity(target)).activity

      expect(activity.truncated).toBe(true)
      expect(activity.threadsTruncated).toBe(false)
      expect(activity.reviewsTruncated).toBe(true)
      expect(port.graphqlCalls()).toHaveLength(5)
    }),
  )

  it.effect('says the threads are cut only when a thread is left at its page limit', () =>
    Effect.gen(function* () {
      const page = activityAnswer({ reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 'more-threads' }, nodes: [thread('t')] } })
      const { strategy, port } = yield* replaying([page, page, page, page, page])

      const result = yield* strategy.pullRequestActivity(target)
      const activity = result.activity

      expect(activity.truncated).toBe(true)
      expect(activity.threadsTruncated).toBe(true)
      expect(activity.commentsTruncated).toBe(false)
      expect(activity.reviewsTruncated).toBe(false)
      expect(result.cursors).toEqual({ comments: null, reviews: null, threads: 'more-threads' })
      expect(port.graphqlCalls()).toHaveLength(5)
    }),
  )

  it.effect('reads the connection totals and counts what exists past the pages read', () =>
    Effect.gen(function* () {
      const { strategy } = yield* replaying([
        activityAnswer({
          comments: { totalCount: 12, pageInfo: lastPage, nodes: [comment('c1')] },
          reviews: {
            totalCount: 7,
            pageInfo: lastPage,
            nodes: [{ ...remark('approval'), state: 'APPROVED', submittedAt: '2026-12-13T12:00:00Z', commit: { oid: head }, viewerDidAuthor: false }],
          },
          reviewThreads: { totalCount: 9, pageInfo: lastPage, nodes: [thread('t1')] },
        }),
      ])

      const { activity } = yield* strategy.pullRequestActivity(target)

      expect(activity).toMatchObject({
        commentsTotalCount: 12,
        reviewsTotalCount: 7,
        threadsTotalCount: 9,
        commentsTruncated: false,
        reviewsTruncated: false,
        threadsTruncated: false,
      })
    }),
  )

  it.effect('appears each item once by id when GitHub moves it into the next page', () =>
    Effect.gen(function* () {
      const { strategy } = yield* replaying([
        activityAnswer({
          comments: { totalCount: 3, pageInfo: { hasNextPage: true, endCursor: 'c2' }, nodes: [comment('c1'), comment('c2')] },
          reviews: { totalCount: 0, pageInfo: lastPage, nodes: [] },
          reviewThreads: { totalCount: 0, pageInfo: lastPage, nodes: [] },
        }),
        activityAnswer({
          comments: { totalCount: 3, pageInfo: lastPage, nodes: [comment('c2'), comment('c3')] },
          reviews: { totalCount: 0, pageInfo: lastPage, nodes: [] },
          reviewThreads: { totalCount: 0, pageInfo: lastPage, nodes: [] },
        }),
      ])

      const { activity } = yield* strategy.pullRequestActivity(target)

      expect(activity.comments.map(({ id }) => id)).toEqual(['c1', 'c2', 'c3'])
      expect(activity.commentsTotalCount).toBe(3)
    }),
  )

  it.effect('deepens to ten pages when depth is 2 with nothing cached, and continues from the cursors of depth 1', () =>
    Effect.gen(function* () {
      const answers = Array.from({ length: 10 }, (_, index) => threadPageOf(index + 1, index < 9))
      const fresh = yield* replaying(answers)
      const deep = yield* fresh.strategy.pullRequestActivity(target, { depth: 2 })
      expect(fresh.port.graphqlCalls()).toHaveLength(10)
      expect(deep.activity.threads.map(({ id }) => id)).toEqual(answers.map((_, index) => `t${index + 1}`))
      expect(deep.activity.truncated).toBe(false)
      expect(deep.activity.threadsTotalCount).toBe(10)
      expect(deep.continued).toBe(false)

      const continuedRun = yield* replaying([...answers.slice(0, 5), threadPageOf(6, false)])
      const first = yield* continuedRun.strategy.pullRequestActivity(target)
      expect(continuedRun.port.graphqlCalls()).toHaveLength(5)
      expect(first.activity.threadsTruncated).toBe(true)
      const second = yield* continuedRun.strategy.pullRequestActivity(target, {
        depth: 2,
        from: { depth: 1, activity: first.activity, cursors: first.cursors },
      })
      expect(continuedRun.port.graphqlCalls()).toHaveLength(6)
      expect(continuedRun.port.graphqlCalls()[5]?.variables).toEqual({
        owner: 'octo-org',
        name: 'octo-repo',
        number: 7,
        withComments: false,
        withReviews: false,
        withThreads: true,
        commentsAfter: null,
        reviewsAfter: null,
        threadsAfter: 't5',
      })
      expect(second.continued).toBe(true)
      expect(second.activity.threads.map(({ id }) => id)).toEqual(answers.slice(0, 6).map((_, index) => `t${index + 1}`))
      expect(second.activity.threadsTruncated).toBe(false)
    }),
  )

  it.effect('reads everything again when the head commit moved between the cached part and the following page', () =>
    Effect.gen(function* () {
      const oldHead = 'old-head'
      const firstPages = Array.from({ length: 5 }, (_, index) => threadPagesOf(oldHead, index + 1, true, 6))
      const probe = threadPagesOf(head, 99, false, 1)
      const fresh = threadPagesOf(head, 100, false, 1)
      const { strategy, port } = yield* replaying([...firstPages, probe, fresh])

      const first = yield* strategy.pullRequestActivity(target)
      expect(first.activity.threads.map(({ id }) => id)).toEqual(['t1', 't2', 't3', 't4', 't5'])
      const second = yield* strategy.pullRequestActivity(target, {
        depth: 2,
        from: { depth: 1, activity: first.activity, cursors: first.cursors },
      })

      expect(port.graphqlCalls()).toHaveLength(7)
      expect(port.graphqlCalls()[5]?.variables).toMatchObject({ threadsAfter: 't5', withThreads: true, withComments: false, withReviews: false })
      expect(port.graphqlCalls()[6]?.variables).toEqual({
        owner: 'octo-org',
        name: 'octo-repo',
        number: 7,
        withComments: true,
        withReviews: true,
        withThreads: true,
        commentsAfter: null,
        reviewsAfter: null,
        threadsAfter: null,
      })
      expect(second.continued).toBe(false)
      expect(second.activity.headSha).toBe(head)
      expect(second.activity.threads.map(({ id }) => id)).toEqual(['t100'])
      expect(second.activity.threadsTotalCount).toBe(1)
    }),
  )

  it.effect(
    'tells what the viewer may do: the author gives no verdict, a reader requests no reviewer, a locked conversation or an archived repository takes no review',
    () =>
      Effect.gen(function* () {
        const all = ['comment', 'approve', 'request-changes']

        expect(yield* permissionsOf({ viewerDidAuthor: true }, {})).toEqual({
          comment: true,
          verdicts: ['comment'],
          requestReviewers: true,
          approvalCounts: true,
        })
        expect(yield* permissionsOf({ locked: true }, { viewerPermission: 'READ' })).toEqual({
          comment: false,
          verdicts: [],
          requestReviewers: false,
          approvalCounts: false,
        })
        expect(yield* permissionsOf({}, { viewerPermission: 'TRIAGE' })).toEqual({
          comment: true,
          verdicts: all,
          requestReviewers: true,
          approvalCounts: false,
        })
        expect(yield* permissionsOf({}, { isArchived: true })).toMatchObject({ comment: false, verdicts: [], requestReviewers: false })
      }),
  )
})

describe('GitHubStrategy.reviewThreadComments', () => {
  it.effect('reads the comments after the cursor', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* replaying([laterCommentsOf(nodeId)])
      const page = yield* strategy.reviewThreadComments(target, 't1', 'after-20')
      expect(page.comments.map(({ id }) => id)).toEqual(['later'])
      expect(page.nextCommentsCursor).toBeNull()
      expect(port.graphqlCalls()[0]?.variables).toMatchObject({ threadId: 't1', after: 'after-20' })
    }),
  )

  it.effect('reads no thread of another pull request', () =>
    Effect.gen(function* () {
      const { strategy } = yield* replaying([laterCommentsOf('PR_other')])
      const error = yield* Effect.flip(strategy.reviewThreadComments(target, 't1', 'after-20'))
      expect(error._tag).toBe('ForgeRequestFailed')
    }),
  )
})

describe('GitHubStrategy.reviewerCandidates', () => {
  it.effect('lists the reviewers already asked first, teams included, and leaves the author out', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* replaying([
        {
          _tag: 'Answer',
          data: {
            repository: {
              assignableUsers: { pageInfo: { hasNextPage: true }, nodes: [person('ada'), person('grace'), person('linus')] },
              pullRequest: {
                author: { login: 'ada' },
                reviewRequests: {
                  nodes: [
                    { requestedReviewer: person('grace') },
                    { requestedReviewer: { slug: 'core', teamName: 'Core', teamAvatarUrl: null } },
                    { requestedReviewer: {} },
                  ],
                },
              },
            },
          },
        },
      ])

      const found = yield* strategy.reviewerCandidates(target, '')

      expect(found.truncated).toBe(true)
      expect(found.candidates.map(({ login, kind, isRequested }) => [login, kind, isRequested])).toEqual([
        ['grace', 'person', true],
        ['core', 'team', true],
        ['linus', 'person', false],
      ])
      expect(port.graphqlCalls()[0]?.variables).toMatchObject({ search: '' })
    }),
  )
})

const answeredIn = (state: string): GraphqlReplay => ({
  _tag: 'Answer',
  data: { addPullRequestReviewThreadReply: { comment: { id: 'c9', state } } },
})

describe('GitHubStrategy.runReviewWrite', () => {
  const review = {
    _tag: 'SubmitReview',
    verdict: 'request-changes',
    body: 'Two things.',
    comments: [
      { anchor: { path: 'src/queue.ts', start: null, end: { side: 'new', line: 12 } }, body: 'Why?' },
      { anchor: { path: 'src/queue.ts', start: { side: 'old', line: 3 }, end: { side: 'new', line: 5 } }, body: 'Split this.' },
    ],
    expectedHeadSha: head,
  } satisfies PullRequestReviewWrite

  it.effect('submits the verdict, the summary and the inline comments in one mutation, on the commit the person reviewed', () =>
    Effect.gen(function* () {
      const { outcome, calls } = yield* runWrite(review, [repositoryAnswer(standing()), accepted('addPullRequestReview')])

      expect(outcome).toEqual({ _tag: 'Done' })
      expect(calls[1]).toEqual({
        operationName: 'PrCockpitSubmitReview',
        variables: {
          pullRequestId: nodeId,
          commitOID: head,
          event: 'REQUEST_CHANGES',
          body: 'Two things.',
          threads: [
            { path: 'src/queue.ts', body: 'Why?', line: 12, side: 'RIGHT' },
            { path: 'src/queue.ts', body: 'Split this.', line: 5, side: 'RIGHT', startLine: 3, startSide: 'LEFT' },
          ],
        },
      })
    }),
  )

  it.effect('sends line, side, startLine and startSide for a review holding only that comment, and none of the start fields on a one-line comment', () =>
    Effect.gen(function* () {
      const range = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: '',
        comments: [{ anchor: { path: 'src/queue.ts', start: { side: 'old', line: 3 }, end: { side: 'new', line: 5 } }, body: 'Split this.' }],
        expectedHeadSha: head,
      } satisfies PullRequestReviewWrite
      const onlyRange = yield* runWrite(range, [repositoryAnswer(standing()), accepted('addPullRequestReview')])
      expect(onlyRange.outcome).toEqual({ _tag: 'Done' })
      expect(onlyRange.calls[1]).toEqual({
        operationName: 'PrCockpitSubmitReview',
        variables: {
          pullRequestId: nodeId,
          commitOID: head,
          event: 'COMMENT',
          body: null,
          threads: [{ path: 'src/queue.ts', body: 'Split this.', line: 5, side: 'RIGHT', startLine: 3, startSide: 'LEFT' }],
        },
      })

      const several = yield* runWrite(
        {
          ...range,
          verdict: 'request-changes',
          body: 'Two things.',
          comments: [
            { anchor: { path: 'src/queue.ts', start: null, end: { side: 'new', line: 12 } }, body: 'Why?' },
            { anchor: { path: 'src/queue.ts', start: { side: 'old', line: 3 }, end: { side: 'new', line: 5 } }, body: 'Split this.' },
            { anchor: { path: 'src/retry.ts', start: null, end: { side: 'old', line: 2 } }, body: 'Unused?' },
          ],
        },
        [repositoryAnswer(standing()), accepted('addPullRequestReview')],
      )
      expect(several.outcome).toEqual({ _tag: 'Done' })
      expect(several.calls[1]).toEqual({
        operationName: 'PrCockpitSubmitReview',
        variables: {
          pullRequestId: nodeId,
          commitOID: head,
          event: 'REQUEST_CHANGES',
          body: 'Two things.',
          threads: [
            { path: 'src/queue.ts', body: 'Why?', line: 12, side: 'RIGHT' },
            { path: 'src/queue.ts', body: 'Split this.', line: 5, side: 'RIGHT', startLine: 3, startSide: 'LEFT' },
            { path: 'src/retry.ts', body: 'Unused?', line: 2, side: 'LEFT' },
          ],
        },
      })
    }),
  )

  it.effect('submits nothing when the head moved', () =>
    Effect.gen(function* () {
      const { outcome, calls } = yield* runWrite(review, [repositoryAnswer(standing({ headRefOid: 'pushed' }))])
      expect(outcome).toEqual({ _tag: 'HeadMoved', headSha: 'pushed' })
      expect(calls).toHaveLength(1)
    }),
  )

  it.effect('gives no verdict on the viewer’s own pull request', () =>
    Effect.gen(function* () {
      const { outcome, calls } = yield* runWrite({ ...review, verdict: 'approve' }, [repositoryAnswer(standing({ viewerDidAuthor: true }))])
      expect(outcome).toEqual({ _tag: 'NotPermitted', message: 'GitHub lets nobody approve their own pull request.' })
      expect(calls).toHaveLength(1)
    }),
  )

  it.effect('writes to no comment or thread of another pull request', () =>
    Effect.gen(function* () {
      const { outcome, calls } = yield* runWrite({ _tag: 'SetThreadResolved', threadId: 't9', resolved: true }, [
        repositoryAnswer(standing(), {}, { node: { ofThread: { id: 'PR_other' } } }),
      ])
      expect(outcome).toMatchObject({ _tag: 'Blocked' })
      expect(calls).toHaveLength(1)
    }),
  )

  const subjectWrites: ReadonlyArray<{
    readonly write: PullRequestReviewWrite
    readonly subject: string
    readonly operationName: string
    readonly field: string
    readonly variables: object
  }> = [
    {
      write: { _tag: 'Reply', threadId: 't1', body: 'Fixed.' },
      subject: 'ofThread',
      operationName: 'PrCockpitReplyToThread',
      field: 'addPullRequestReviewThreadReply',
      variables: { threadId: 't1', body: 'Fixed.' },
    },
    {
      write: { _tag: 'SetThreadResolved', threadId: 't1', resolved: false },
      subject: 'ofThread',
      operationName: 'PrCockpitReopenThread',
      field: 'unresolveReviewThread',
      variables: { threadId: 't1' },
    },
    {
      write: { _tag: 'EditComment', commentId: 'c1', place: 'thread', body: 'Better.' },
      subject: 'ofThreadComment',
      operationName: 'PrCockpitEditThreadComment',
      field: 'updatePullRequestReviewComment',
      variables: { commentId: 'c1', body: 'Better.' },
    },
    {
      write: { _tag: 'SetReaction', subjectId: 'r1', content: 'thumbs-up', reacted: false },
      subject: 'ofReview',
      operationName: 'PrCockpitRemoveReaction',
      field: 'removeReaction',
      variables: { subjectId: 'r1', content: 'THUMBS_UP' },
    },
  ]
  for (const { write, subject, operationName, field, variables } of subjectWrites) {
    it.effect(`sends ${operationName} for ${write._tag}`, () =>
      Effect.gen(function* () {
        const { outcome, calls } = yield* runWrite(write, [repositoryAnswer(standing(), {}, { node: { [subject]: { id: nodeId } } }), accepted(field)])
        expect(outcome).toEqual({ _tag: 'Done' })
        expect(calls[1]).toEqual({ operationName, variables })
      }),
    )
  }

  it.effect('says a comment may have been posted when GitHub’s answer is lost', () =>
    Effect.gen(function* () {
      const lost: GraphqlReplay = { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 502, message: 'bad gateway' }) }
      const { outcome, calls } = yield* runWrite({ _tag: 'Comment', body: 'Hello' }, [repositoryAnswer(standing()), lost])
      expect(outcome).toMatchObject({ _tag: 'Unconfirmed' })
      expect('message' in outcome ? outcome.message : '').toContain('did not confirm your comment on octo-org/octo-repo#7, which may have happened')
      expect(calls).toHaveLength(2)
    }),
  )

  it.effect('says a comment may have been posted when GitHub answers 2xx with an unreadable body', () =>
    Effect.gen(function* () {
      const unreadable: GraphqlReplay = {
        _tag: 'Failure',
        error: new GitHubRequestFailed({ host, status: 200, message: 'GitHub answer unreadable: graphql is not JSON' }),
      }
      const { outcome } = yield* runWrite({ _tag: 'Comment', body: 'Hello' }, [repositoryAnswer(standing()), unreadable])
      expect(outcome).toMatchObject({
        _tag: 'Unconfirmed',
        message: expect.stringContaining('did not confirm your comment on octo-org/octo-repo#7, which may have happened'),
      })
    }),
  )

  it.effect('tells a reply GitHub put in the viewer’s unsubmitted review from one others can read', () =>
    Effect.gen(function* () {
      const reply: PullRequestReviewWrite = { _tag: 'Reply', threadId: 't1', body: 'Fixed.' }
      const inThread = repositoryAnswer(standing(), {}, { node: { ofThread: { id: nodeId } } })

      expect((yield* runWrite(reply, [inThread, answeredIn('PENDING')])).outcome).toEqual({ _tag: 'HeldInPendingReview' })
      expect((yield* runWrite(reply, [inThread, answeredIn('SUBMITTED')])).outcome).toEqual({ _tag: 'Done' })
    }),
  )

  it.effect('says what to do when GitHub takes no review because one is waiting there unsubmitted', () =>
    Effect.gen(function* () {
      const refusal = 'User can only have one pending review per pull request'
      const { outcome } = yield* runWrite(review, [
        repositoryAnswer(standing()),
        { _tag: 'Answer', data: { addPullRequestReview: null }, errors: [{ type: 'UNPROCESSABLE', message: refusal }] },
      ])
      expect(outcome).toMatchObject({ _tag: 'Blocked' })
      expect('message' in outcome ? outcome.message : '').toContain('Submit or discard it on GitHub')
      expect('message' in outcome ? outcome.message : '').toContain(refusal)
    }),
  )

  const requestGrace: PullRequestReviewWrite = { _tag: 'SetReviewerRequested', reviewer: { login: 'grace', kind: 'person' }, requested: true }

  it.effect('requests a person’s review and takes back a team’s over REST', () =>
    Effect.gen(function* () {
      const ok: RestReplay = { _tag: 'Answer', body: {} }
      const asked = yield* runWrite(requestGrace, [repositoryAnswer(standing())], ok)
      const removed = yield* runWrite(
        { _tag: 'SetReviewerRequested', reviewer: { login: 'core', kind: 'team' }, requested: false },
        [repositoryAnswer(standing())],
        ok,
      )
      const path = '/repos/octo-org/octo-repo/pulls/7/requested_reviewers'

      expect(asked.outcome).toEqual({ _tag: 'Done' })
      expect(asked.restCalls).toEqual([{ method: 'POST', path, body: { reviewers: ['grace'] } }])
      expect(removed.restCalls).toEqual([{ method: 'DELETE', path, body: { reviewers: [], team_reviewers: ['core'] } }])
    }),
  )

  it.effect('says a reviewer request may have happened when GitHub answers 2xx with an unreadable body', () =>
    Effect.gen(function* () {
      const unreadable: RestReplay = {
        _tag: 'Failure',
        error: new GitHubRequestFailed({
          host,
          status: 200,
          message: 'GitHub answer unreadable: POST /repos/octo-org/octo-repo/pulls/7/requested_reviewers is not JSON',
        }),
      }
      const { outcome } = yield* runWrite(requestGrace, [repositoryAnswer(standing())], unreadable)
      expect(outcome).toMatchObject({
        _tag: 'ForgeRequestFailed',
        message:
          'GitHub did not confirm the reviewers of octo-org/octo-repo#7, which may have happened: GitHub answer unreadable: POST /repos/octo-org/octo-repo/pulls/7/requested_reviewers is not JSON. Read the pull request again before you retry.',
      })
    }),
  )

  it.effect('gives GitHub’s own words when it refuses a reviewer', () =>
    Effect.gen(function* () {
      const refusal = 'Reviews may only be requested from collaborators.'
      const { outcome } = yield* runWrite(requestGrace, [repositoryAnswer(standing())], {
        _tag: 'Failure',
        error: new GitHubRequestFailed({ host, status: 422, message: 'POST answered 422', refusal }),
      })
      expect(outcome).toEqual({ _tag: 'Blocked', message: refusal })
    }),
  )
})
