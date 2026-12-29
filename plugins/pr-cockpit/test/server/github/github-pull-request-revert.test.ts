import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay } from '../../support/replaying-github-port.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const nodeId = 'PR_kwDOAbCdEf5xYz12'
const revert = PullRequestAction.cases.revert.make({})

const actionTarget = (state: 'OPEN' | 'CLOSED' | 'MERGED' = 'MERGED') =>
  ({
    _tag: 'Answer',
    data: { repository: { pullRequest: { id: nodeId, state, isDraft: false, headRefOid: 'df52a2691ec8df8e545c0762920b09795c74d3d2' } } },
  }) satisfies GraphqlReplay

const reverted = (id: string | null = 'PR_revert') =>
  ({ _tag: 'Answer', data: { revertPullRequest: { revertPullRequest: id === null ? null : { id } } } }) satisfies GraphqlReplay

const refused = (type: string | undefined, message: string) =>
  ({ _tag: 'Answer', data: { revertPullRequest: null }, errors: [{ message, type }] }) satisfies GraphqlReplay

const errored = (type: string | undefined, message: string) => ({ _tag: 'Answer', data: null, errors: [{ message, type }] }) satisfies GraphqlReplay

const runRevert = (answers: ReadonlyArray<GraphqlReplay>) =>
  Effect.gen(function* () {
    let next = 0
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: () => {
        const answer = answers[Math.min(next, answers.length - 1)] ?? actionTarget()
        next += 1
        return answer
      },
    })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const settled = yield* Effect.result(strategy.runAction(target, revert))

    return {
      result: settled._tag === 'Success' ? ({ _tag: 'Success', success: settled.success } as const) : ({ _tag: 'Failure', failure: settled.failure } as const),
      calls: replaying.graphqlCalls(),
    }
  })

describe('GitHubStrategy revert', () => {
  it.effect('reverts a merged pull request with `revertPullRequest` pinned to its node id, accepted only with a revert pull request in the answer', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runRevert([actionTarget('MERGED'), reverted()])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls).toEqual([
        { operationName: 'PrCockpitPullRequestActionTarget', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } },
        { operationName: 'PrCockpitRevertPullRequest', variables: { pullRequestId: nodeId } },
      ])
    }),
  )

  it.effect('refuses an open or closed pull request before any write', () =>
    Effect.gen(function* () {
      for (const state of ['OPEN', 'CLOSED'] as const) {
        const { result, calls } = yield* runRevert([actionTarget(state), reverted()])
        expect(result).toEqual({
          _tag: 'Success',
          success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is not merged: only a merged pull request can be reverted.' },
        })
        expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
      }
    }),
  )

  it.effect('reports a forbidden mutation as not permitted, and every other refusal type with GitHub’s words', () =>
    Effect.gen(function* () {
      const forbidden = yield* runRevert([actionTarget('MERGED'), refused('FORBIDDEN', 'ada may not revert this pull request')])
      expect(forbidden.result).toEqual({ _tag: 'Success', success: { _tag: 'NotPermitted', message: 'ada may not revert this pull request' } })

      for (const type of ['INSUFFICIENT_SCOPES', 'RATE_LIMIT', 'RATE_LIMITED', 'STALE_DATA', 'UNPROCESSABLE'] as const) {
        const outcome = yield* runRevert([actionTarget('MERGED'), refused(type, `Refused with ${type}.`)])
        expect(outcome.result, type).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: `Refused with ${type}.` } })
      }
    }),
  )

  it.effect('treats untyped, internal and service answers without revert data as unknown, not refused, keeping GitHub’s words', () =>
    Effect.gen(function* () {
      for (const type of [undefined, 'INTERNAL', 'SERVICE_UNAVAILABLE', 'UNKNOWN'] as const) {
        const lost = yield* runRevert([actionTarget('MERGED'), errored(type, 'Something went wrong while executing your query.')])
        expect(lost.result._tag, String(type)).toBe('Failure')
        if (lost.result._tag === 'Failure') {
          expect(lost.result.failure).toMatchObject({ _tag: 'ForgeRequestFailed', host, unknown: true })
          expect(lost.result.failure.message).toBe(
            'GitHub did not confirm whether the revert pull request for octo-org/octo-repo#7 was opened. Something went wrong while executing your query.',
          )
        }
      }
    }),
  )

  it.effect('keeps GitHub’s joined error messages, request id included, when the revert result is unknown', () =>
    Effect.gen(function* () {
      const requestId = '7571:3FF6:552G94B:69F45B7:5913BBEQ'
      const first = `Something went wrong while executing your query. Please include \`${requestId}\` when reporting this issue.`
      const second = 'Internal server error.'
      const lost = yield* runRevert([
        actionTarget('MERGED'),
        {
          _tag: 'Answer',
          data: null,
          errors: [
            { message: first, type: undefined },
            { message: second, type: 'INTERNAL' },
          ],
        },
      ])
      expect(lost.result._tag).toBe('Failure')
      if (lost.result._tag === 'Failure') {
        expect(lost.result.failure).toMatchObject({ _tag: 'ForgeRequestFailed', host, unknown: true })
        expect(lost.result.failure.message).toBe(
          `GitHub did not confirm whether the revert pull request for octo-org/octo-repo#7 was opened. ${first} ${second}`,
        )
      }
    }),
  )

  it.effect('answers a timed-out or failed call as unknown', () =>
    Effect.gen(function* () {
      for (const status of [null, 500] as const) {
        const lost = yield* runRevert([
          actionTarget('MERGED'),
          { _tag: 'Failure', error: new GitHubRequestFailed({ host, status, message: `graphql answered ${String(status)}` }) },
        ])
        expect(lost.result._tag, String(status)).toBe('Failure')
        if (lost.result._tag === 'Failure') {
          expect(lost.result.failure).toMatchObject({ _tag: 'ForgeRequestFailed', host, unknown: true })
          expect(lost.result.failure.message).toBe(
            `GitHub did not confirm whether the revert pull request for octo-org/octo-repo#7 was opened. graphql answered ${String(status)}`,
          )
        }
        expect(lost.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitRevertPullRequest'])
      }
    }),
  )

  it.effect('treats an answer without a revert pull request as unknown, not done, and reports a missing pull request as not found', () =>
    Effect.gen(function* () {
      const empty = yield* runRevert([actionTarget('MERGED'), reverted(null)])
      expect(empty.result._tag).toBe('Failure')
      if (empty.result._tag === 'Failure') {
        expect(empty.result.failure).toMatchObject({ _tag: 'ForgeRequestFailed', host, unknown: true })
        expect(empty.result.failure.message).toContain('GitHub did not confirm whether the revert pull request for octo-org/octo-repo#7 was opened.')
      }

      const missing = yield* runRevert([
        { _tag: 'Answer', data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }] },
      ])
      expect(missing.result._tag).toBe('Failure')
      if (missing.result._tag === 'Failure') {
        expect(missing.result.failure._tag).toBe('ForgePullRequestNotFound')
      }

      const goneBeforeMutation = yield* runRevert([actionTarget('MERGED'), refused('NOT_FOUND', 'Could not resolve to a PullRequest with the number of 7.')])
      expect(goneBeforeMutation.result._tag).toBe('Failure')
      if (goneBeforeMutation.result._tag === 'Failure') {
        expect(goneBeforeMutation.result.failure._tag).toBe('ForgePullRequestNotFound')
      }
    }),
  )
})
