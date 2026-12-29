import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Schema } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const headSha = 'df52a2691ec8df8e545c0762920b09795c74d3d2'

const checkRun = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  __typename: 'CheckRun',
  name: 'Static',
  status: 'COMPLETED',
  conclusion: 'SUCCESS',
  detailsUrl: 'https://github.com/octo-org/octo-repo/actions/runs/1/job/11',
  startedAt: '2026-12-13T13:35:57Z',
  completedAt: '2026-12-13T13:37:50Z',
  isRequired: true,
  checkSuite: { workflowRun: { workflow: { name: 'Check' } } },
  ...overrides,
})

const statusContext = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  __typename: 'StatusContext',
  context: 'ci/circleci: build',
  state: 'SUCCESS',
  targetUrl: 'https://circleci.example/gh/octo-org/octo-repo/1',
  createdAt: '2026-12-13T13:40:00Z',
  isRequired: false,
  ...overrides,
})

const checksAnswer = (
  contexts: ReadonlyArray<unknown> | null,
  page: { readonly hasNextPage?: boolean; readonly endCursor?: string | null } = {},
): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: {
      pullRequest: {
        headRefOid: headSha,
        commits: {
          nodes: [
            {
              commit: {
                oid: headSha,
                statusCheckRollup:
                  contexts === null
                    ? null
                    : {
                        state: 'PENDING',
                        contexts: { pageInfo: { hasNextPage: page.hasNextPage ?? false, endCursor: page.endCursor ?? null }, nodes: contexts },
                      },
              },
            },
          ],
        },
      },
    },
  },
})

const checksWith = (answer: (call: ReplayedGraphqlCall) => GraphqlReplay) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const checks = yield* strategy.pullRequestChecks(target)

    return { checks, calls: replaying.graphqlCalls() }
  })

describe('GitHubStrategy.pullRequestChecks', () => {
  it.effect('maps CI jobs and commit statuses onto forge-neutral checks, rolled up with the domain rule', () =>
    Effect.gen(function* () {
      const { checks, calls } = yield* checksWith(() => checksAnswer([checkRun(), statusContext()]))

      expect(calls).toEqual([{ operationName: 'PrCockpitPullRequestChecks', variables: { owner: 'octo-org', name: 'octo-repo', number: 7, after: null } }])
      expect(checks.headSha).toBe(headSha)
      expect(checks.rollup).toBe('passing')
      expect(
        checks.checks.map(check => ({
          ...check,
          startedAt: check.startedAt?.epochMilliseconds ?? null,
          completedAt: check.completedAt?.epochMilliseconds ?? null,
        })),
      ).toEqual([
        {
          name: 'Static',
          workflow: 'Check',
          status: 'success',
          detailsUrl: 'https://github.com/octo-org/octo-repo/actions/runs/1/job/11',
          isRequired: true,
          startedAt: Date.parse('2026-12-13T13:35:57Z'),
          completedAt: Date.parse('2026-12-13T13:37:50Z'),
        },
        {
          name: 'ci/circleci: build',
          workflow: null,
          status: 'success',
          detailsUrl: 'https://circleci.example/gh/octo-org/octo-repo/1',
          isRequired: false,
          startedAt: null,
          completedAt: Date.parse('2026-12-13T13:40:00Z'),
        },
      ])
    }),
  )

  it.effect("maps every GitHub job status and conclusion, and every commit status state, to a check's status", () =>
    Effect.gen(function* () {
      const { checks } = yield* checksWith(() =>
        checksAnswer([
          checkRun({ name: 'queued', status: 'QUEUED', conclusion: null, completedAt: null }),
          checkRun({ name: 'running', status: 'IN_PROGRESS', conclusion: null, completedAt: null }),
          checkRun({ name: 'gate', status: 'WAITING', conclusion: null, completedAt: null }),
          checkRun({ name: 'failed', conclusion: 'FAILURE' }),
          checkRun({ name: 'timed out', conclusion: 'TIMED_OUT' }),
          checkRun({ name: 'broken start', conclusion: 'STARTUP_FAILURE' }),
          checkRun({ name: 'cancelled', conclusion: 'CANCELLED' }),
          checkRun({ name: 'asks', conclusion: 'ACTION_REQUIRED' }),
          checkRun({ name: 'neutral', conclusion: 'NEUTRAL' }),
          checkRun({ name: 'stale', conclusion: 'STALE' }),
          checkRun({ name: 'skipped', conclusion: 'SKIPPED' }),
          statusContext({ context: 'expected', state: 'EXPECTED' }),
          statusContext({ context: 'pending status', state: 'PENDING' }),
          statusContext({ context: 'errored', state: 'ERROR' }),
          statusContext({ context: 'failed status', state: 'FAILURE' }),
        ]),
      )

      expect(checks.checks.map(check => [check.name, check.status])).toEqual([
        ['queued', 'pending'],
        ['running', 'pending'],
        ['gate', 'action-required'],
        ['failed', 'failure'],
        ['timed out', 'failure'],
        ['broken start', 'failure'],
        ['cancelled', 'cancelled'],
        ['asks', 'action-required'],
        ['neutral', 'neutral'],
        ['stale', 'neutral'],
        ['skipped', 'skipped'],
        ['expected', 'pending'],
        ['pending status', 'pending'],
        ['errored', 'failure'],
        ['failed status', 'failure'],
      ])
      expect(checks.checks.find(check => check.name === 'pending status')).toMatchObject({
        startedAt: { epochMilliseconds: Date.parse('2026-12-13T13:40:00Z') },
        completedAt: null,
      })
      expect(checks.rollup).toBe('failing')
    }),
  )

  it.effect('has no checks, and a rollup of none, for a head commit nothing ran on', () =>
    Effect.gen(function* () {
      const { checks } = yield* checksWith(() => checksAnswer(null))

      expect(checks).toEqual({ headSha, checks: [], rollup: 'none' })
    }),
  )

  it.effect('reads every page of checks when a commit has more than one page of them', () =>
    Effect.gen(function* () {
      const { checks, calls } = yield* checksWith(call =>
        call.variables['after'] === null
          ? checksAnswer([checkRun({ name: 'first' })], { hasNextPage: true, endCursor: 'page-2' })
          : checksAnswer([checkRun({ name: 'second', conclusion: 'FAILURE' })]),
      )

      expect(checks.checks.map(check => check.name)).toEqual(['first', 'second'])
      expect(checks.rollup).toBe('failing')
      expect(calls.map(call => call.variables['after'])).toEqual([null, 'page-2'])
    }),
  )

  it.effect('leaves the required flag unknown when GitHub does not say', () =>
    Effect.gen(function* () {
      const { checks } = yield* checksWith(() => checksAnswer([checkRun({ isRequired: null, detailsUrl: null, checkSuite: null })]))

      expect(checks.checks[0]).toMatchObject({ isRequired: null, detailsUrl: null, workflow: null })
    }),
  )

  it.effect('reports a missing pull request as not found, and tries once more when GitHub times out', () =>
    Effect.gen(function* () {
      const notFound = yield* Effect.flip(
        checksWith(() => ({
          _tag: 'Answer',
          data: { repository: { pullRequest: null } },
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 7.' }],
        })),
      )
      let attempts = 0
      const recovered = yield* checksWith(() => {
        attempts += 1
        return attempts === 1
          ? { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 502, message: 'GitHub request failed: graphql answered 502' }) }
          : checksAnswer([checkRun()])
      })

      expect(notFound).toMatchObject({ _tag: 'ForgePullRequestNotFound', pullRequest: target })
      expect(recovered.checks.checks).toHaveLength(1)
      expect(recovered.calls).toHaveLength(2)
    }),
  )
})
