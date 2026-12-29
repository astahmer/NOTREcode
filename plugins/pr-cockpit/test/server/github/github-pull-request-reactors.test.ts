import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay } from '../../support/replaying-github-port.ts'
import { GitHubAuthUnavailable } from '../../../src/server/github/github-port.ts'
import { GITHUB_PULL_REQUEST_ACTIVITY_QUERY } from '../../../src/server/github/github-pull-request-activity.ts'
import { GITHUB_PULL_REQUEST_REACTORS_QUERY, GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY } from '../../../src/server/github/github-pull-request-reactors.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const pullRequestId = 'PR_kwDOAbCdEf5xYz12'

const group = (
  content: string,
  totalCount: number,
  nodes: ReadonlyArray<{ readonly login: string } | null>,
  viewerHasReacted = nodes.some(node => node?.login === 'ada'),
) => ({
  content,
  viewerHasReacted,
  reactors: { totalCount, nodes },
})

const subjectAnswer = (groups: ReadonlyArray<object>, alias = 'ofComment', subjectPullRequestId = pullRequestId): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: { pullRequest: { id: pullRequestId } },
    node: { reactionGroups: groups, [alias]: { id: subjectPullRequestId } },
  },
})

const pullRequestAnswer = (groups: ReadonlyArray<object>): GraphqlReplay => ({
  _tag: 'Answer',
  data: { repository: { pullRequest: { id: pullRequestId, reactionGroups: groups } } },
})

const strategyWith = (replay: GraphqlReplay | ((call: { readonly operationName: string }) => GraphqlReplay)) =>
  Effect.gen(function* () {
    const port = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: typeof replay === 'function' ? replay : () => replay,
    })
    return { strategy: yield* makeGitHubStrategy(port.port), port }
  })

describe('GitHubStrategy.pullRequestReactors', () => {
  it('asks two valid documents, with a non-null subject id and three separate pull request aliases under node', () => {
    expect(GITHUB_PULL_REQUEST_REACTORS_QUERY).toContain('$owner: String!, $name: String!, $number: Int!')
    expect(GITHUB_PULL_REQUEST_REACTORS_QUERY).not.toContain('$subjectId')
    expect(GITHUB_PULL_REQUEST_REACTORS_QUERY).not.toContain('node(')
    expect(GITHUB_PULL_REQUEST_REACTORS_QUERY).toContain('reactors(first: 20)')
    expect(GITHUB_PULL_REQUEST_REACTORS_QUERY).toContain('viewerHasReacted')

    expect(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY).toContain('$owner: String!, $name: String!, $number: Int!, $subjectId: ID!')
    expect(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY).not.toContain('$subjectId: ID,')
    expect(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY).toContain('ofComment: pullRequest { id }')
    expect(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY).toContain('ofReview: pullRequest { id }')
    expect(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY).toContain('ofThreadComment: pullRequest { id }')
    expect(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY).not.toContain('subjectPullRequestId')
    expect(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY).not.toMatch(/\n\s*pullRequest\s*\{/u)

    expect(GITHUB_PULL_REQUEST_ACTIVITY_QUERY).toContain('reactionGroups { content viewerHasReacted reactors { totalCount } }')
    expect(GITHUB_PULL_REQUEST_ACTIVITY_QUERY).not.toContain('reactors(first: 20)')
  })

  it.effect('keeps the viewer first as you, a gone account as someone and a bot by login', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* strategyWith(
        subjectAnswer([
          group('THUMBS_UP', 4, [null, { login: 'bo' }, { login: 'ada' }, { login: 'dependabot-bot' }]),
          group('EYES', 0, []),
          group('HEART', 2, [{ login: 'ada' }, { login: 'grace' }]),
        ]),
      )

      const answer = yield* strategy.pullRequestReactors(target, 'IC_1')

      expect(answer).toEqual({
        reactions: [
          { content: 'thumbs-up', count: 4, names: ['you', 'someone', 'bo', 'dependabot-bot'] },
          { content: 'heart', count: 2, names: ['you', 'grace'] },
        ],
      })
      expect(port.graphqlCalls()[0]).toMatchObject({
        operationName: 'PrCockpitPullRequestRemarkReactors',
        variables: { owner: 'octo-org', name: 'octo-repo', number: 7, subjectId: 'IC_1' },
      })
    }),
  )

  it.effect('keeps only the first 20 names and the total count for a reaction with more people, and puts you first when you are past them', () =>
    Effect.gen(function* () {
      const withViewer = Array.from({ length: 20 }, (_, index) => ({ login: index === 0 ? 'ada' : `person-${index}` }))
      const hiddenViewer = Array.from({ length: 20 }, (_, index) => ({ login: `person-${index + 1}` }))
      const { strategy } = yield* strategyWith(subjectAnswer([group('ROCKET', 32, withViewer), group('HEART', 40, hiddenViewer, true)]))

      const answer = yield* strategy.pullRequestReactors(target, 'IC_1')

      expect(answer.reactions[0]).toMatchObject({ count: 32 })
      expect(answer.reactions[0]?.names).toHaveLength(20)
      expect(answer.reactions[0]?.names[0]).toBe('you')
      expect(answer.reactions[0]?.names.at(-1)).toBe('person-19')
      expect(answer.reactions[1]?.count).toBe(40)
      expect(answer.reactions[1]?.names).toHaveLength(20)
      expect(answer.reactions[1]?.names[0]).toBe('you')
      expect(answer.reactions[1]?.names[1]).toBe('person-1')
      expect(answer.reactions[1]?.names.at(-1)).toBe('person-19')
    }),
  )

  it.effect('reads the pull request’s own reactions with the description document, and accepts every remark alias', () =>
    Effect.gen(function* () {
      for (const alias of ['ofComment', 'ofReview', 'ofThreadComment']) {
        const { strategy } = yield* strategyWith(subjectAnswer([group('HEART', 1, [{ login: 'grace' }])], alias))
        expect(yield* strategy.pullRequestReactors(target, 'IC_1')).toEqual({ reactions: [{ content: 'heart', count: 1, names: ['grace'] }] })
      }

      const { strategy, port } = yield* strategyWith(pullRequestAnswer([group('HOORAY', 1, [{ login: 'linus' }])]))
      const answer = yield* strategy.pullRequestReactors(target, null)

      expect(answer).toEqual({ reactions: [{ content: 'hooray', count: 1, names: ['linus'] }] })
      expect(port.graphqlCalls()[0]).toMatchObject({
        operationName: 'PrCockpitPullRequestReactors',
        variables: { owner: 'octo-org', name: 'octo-repo', number: 7 },
      })
    }),
  )

  it.effect('refuses a subject from another pull request or one the forge no longer shows', () =>
    Effect.gen(function* () {
      const other = yield* strategyWith(subjectAnswer([group('HEART', 1, [{ login: 'grace' }])], 'ofComment', 'PR_other'))
      const otherError = yield* Effect.flip(other.strategy.pullRequestReactors(target, 'IC_1'))
      expect(otherError).toMatchObject({ _tag: 'ForgeRequestFailed', message: expect.stringContaining('no such reaction subject') })

      const gone = yield* strategyWith({
        _tag: 'Answer',
        data: { repository: { pullRequest: { id: pullRequestId } }, node: null },
      })
      const goneError = yield* Effect.flip(gone.strategy.pullRequestReactors(target, 'IC_gone'))
      expect(goneError).toMatchObject({ _tag: 'ForgeRequestFailed', message: expect.stringContaining('no such reaction subject') })
    }),
  )

  it.effect('answers a refused sign-in and an unreadable answer as forge failures', () =>
    Effect.gen(function* () {
      const unauthorized = makeReplayingGitHubPort({
        viewer: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'Nobody is signed in.' }),
      })
      const signedOut = yield* makeGitHubStrategy(unauthorized.port)
      const signInError = yield* Effect.flip(signedOut.pullRequestReactors(target, 'IC_1'))
      expect(signInError).toMatchObject({ _tag: 'ForgeSignInRequired', host: 'github.com' })

      const refused = yield* strategyWith({
        _tag: 'Answer',
        data: { repository: null },
        errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }],
      })
      const refusedError = yield* Effect.flip(refused.strategy.pullRequestReactors(target, 'IC_1'))
      expect(refusedError).toMatchObject({ _tag: 'ForgeRequestFailed', message: expect.stringContaining('Resource not accessible') })

      const unreadable = yield* strategyWith({
        _tag: 'Answer',
        data: {
          repository: { pullRequest: { id: pullRequestId, reactionGroups: 'not groups' } },
        },
      })
      const unreadableError = yield* Effect.flip(unreadable.strategy.pullRequestReactors(target, null))
      expect(unreadableError).toMatchObject({ _tag: 'ForgeRequestFailed', message: expect.stringContaining('answer unreadable') })
    }),
  )
})
