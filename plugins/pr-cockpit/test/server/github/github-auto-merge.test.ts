import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { repositoryOfTarget } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import { ForgePullRequestNotFound, ForgeRequestFailed } from '../../../src/server/forge/forge-strategy.ts'
import {
  disableGitHubAutoMerge,
  enableGitHubAutoMerge,
  GITHUB_DISABLE_PULL_REQUEST_AUTO_MERGE_MUTATION,
  GITHUB_ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION,
} from '../../../src/server/github/github-auto-merge.ts'
import type { GitHubAutoMergeContext } from '../../../src/server/github/github-auto-merge.ts'
import {
  GITHUB_PULL_REQUEST_ACTION_TARGET_QUERY,
  gitHubActionRefusalOf,
  GitHubActionTargetData,
} from '../../../src/server/github/github-pull-request-actions.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')

const isJsonAnswer = Schema.is(Schema.Json)
const target = makePullRequestTarget(7)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const newHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const nodeId = 'PR_kwDOAbCdEf5xYz12'

type MergeState = { readonly mergeMethod: 'MERGE' | 'SQUASH' | 'REBASE' } | null

const actionTarget = (
  pullRequest: {
    readonly state?: 'OPEN' | 'CLOSED' | 'MERGED'
    readonly isDraft?: boolean
    readonly headRefOid?: string
    readonly autoMergeRequest?: MergeState
  } | null,
): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: {
      pullRequest:
        pullRequest === null
          ? null
          : {
              id: nodeId,
              state: pullRequest.state ?? 'OPEN',
              isDraft: pullRequest.isDraft ?? false,
              headRefOid: pullRequest.headRefOid ?? seenHead,
              autoMergeRequest: pullRequest.autoMergeRequest ?? null,
            },
    },
  },
})

const enabledAnswer = (mergeMethod: 'MERGE' | 'SQUASH' | 'REBASE' = 'SQUASH'): GraphqlReplay => ({
  _tag: 'Answer',
  data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { mergeMethod } } } },
})

const disabledAnswer: GraphqlReplay = {
  _tag: 'Answer',
  data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } },
}

const refused = (field: string, type: string | undefined, message: string): GraphqlReplay => ({
  _tag: 'Answer',
  data: { [field]: null },
  errors: [{ message, type }],
})

const failure = (status: number | null, message: string): GraphqlReplay => ({
  _tag: 'Failure',
  error: new GitHubRequestFailed({ host, status, message }),
})

const decodeTarget = Schema.decodeUnknownEffect(GitHubActionTargetData)

const contextOf = (replaying: ReplayingGitHubPort): GitHubAutoMergeContext => {
  const readActionTarget: GitHubAutoMergeContext['readActionTarget'] = pullRequest =>
    Effect.gen(function* () {
      const { owner, name } = repositoryOfTarget(pullRequest)
      const response = yield* replaying.port
        .graphql(GITHUB_PULL_REQUEST_ACTION_TARGET_QUERY, { owner, name, number: pullRequest.number })
        .pipe(Effect.mapError(error => new ForgeRequestFailed({ host, message: error.message })))
      const data = yield* decodeTarget(response.data).pipe(
        Effect.mapError(
          () => new ForgeRequestFailed({ host, message: `GitHub pull request answer unreadable: ${response.errors[0]?.message ?? 'not in its shape'}` }),
        ),
      )
      const found = data.repository?.pullRequest ?? null
      if (found === null) {
        const notFound = response.errors.find(error => error.type === 'NOT_FOUND')
        return yield* new ForgePullRequestNotFound({
          pullRequest,
          message:
            notFound === undefined
              ? `GitHub pull request answer unreadable: no pull request ${pullRequest.repository}#${pullRequest.number}`
              : `GitHub shows no pull request ${host}/${pullRequest.repository}#${pullRequest.number}: ${notFound.message}`,
        })
      }

      return found
    })
  const runMutation: GitHubAutoMergeContext['runMutation'] = (pullRequest, what, mutation, variables, accepted) =>
    Effect.gen(function* () {
      const sent = yield* Effect.result(replaying.port.graphql(mutation, variables))
      if (sent._tag === 'Failure') {
        const error = sent.failure
        if (error._tag === 'GitHubRequestFailed' && (error.status === null || error.status >= 500)) {
          return yield* new ForgeRequestFailed({
            host,
            message: `GitHub did not confirm ${what.lost} ${pullRequest.repository}#${pullRequest.number}, which may have happened: ${error.message}. Read the pull request again before you retry.`,
            unknown: true,
          })
        }
        return yield* new ForgeRequestFailed({ host, message: error.message })
      }
      const response = sent.success
      if (isJsonAnswer(response.data) && accepted(response.data)) {
        return { _tag: 'Accepted', data: response.data } as const
      }
      const refusal = gitHubActionRefusalOf(response.errors)
      if (refusal === null) {
        return yield* new ForgeRequestFailed({ host, message: `GitHub ${what.name} answer unreadable: neither done nor refused` })
      }
      if (refusal._tag === 'NotFound') {
        return yield* new ForgePullRequestNotFound({
          pullRequest,
          message: `GitHub shows no pull request ${host}/${pullRequest.repository}#${pullRequest.number}: ${refusal.message}`,
        })
      }

      return refusal
    })
  return { readActionTarget, runMutation }
}

const settledOf = <A, E>(result: { readonly _tag: 'Success'; readonly success: A } | { readonly _tag: 'Failure'; readonly failure: E }) =>
  result._tag === 'Success' ? { _tag: 'Success' as const, success: result.success } : { _tag: 'Failure' as const, failure: result.failure }

const runWith = <A, E>(run: (context: GitHubAutoMergeContext) => Effect.Effect<A, E>, answers: ReadonlyArray<GraphqlReplay>) =>
  Effect.gen(function* () {
    let next = 0
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: () => {
        const answer = answers[Math.min(next, answers.length - 1)] ?? actionTarget({})
        next += 1
        return answer
      },
    })
    const context = contextOf(replaying)
    const result = settledOf(yield* Effect.result(run(context)))

    return { result, calls: replaying.graphqlCalls() }
  })

const runEnable = (action: { readonly method: 'merge' | 'squash' | 'rebase'; readonly expectedHeadSha: string }, answers: ReadonlyArray<GraphqlReplay>) =>
  runWith(context => enableGitHubAutoMerge(context, target, action), answers)

const runDisable = (answers: ReadonlyArray<GraphqlReplay>) => runWith(context => disableGitHubAutoMerge(context, target), answers)

const runStrategy = (action: PullRequestAction, answers: ReadonlyArray<GraphqlReplay>) =>
  Effect.gen(function* () {
    let next = 0
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: () => {
        const answer = answers[Math.min(next, answers.length - 1)] ?? actionTarget({})
        next += 1
        return answer
      },
    })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const result = settledOf(yield* Effect.result(strategy.runAction(target, action)))

    return { result, calls: replaying.graphqlCalls() }
  })

describe('enableGitHubAutoMerge', () => {
  it.effect('enables auto-merge with the pull request id, the method and the head the person saw', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [actionTarget({}), enabledAnswer('SQUASH')])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls).toEqual([
        { operationName: 'PrCockpitPullRequestActionTarget', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } },
        { operationName: 'PrCockpitEnablePullRequestAutoMerge', variables: { pullRequestId: nodeId, mergeMethod: 'SQUASH', expectedHeadOid: seenHead } },
      ])
      expect(GITHUB_PULL_REQUEST_ACTION_TARGET_QUERY).toContain('autoMergeRequest { mergeMethod }')
      expect(GITHUB_ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION).toContain(
        'enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod, expectedHeadOid: $expectedHeadOid })',
      )
    }),
  )

  it.effect('names each merge method as GitHub does', () =>
    Effect.gen(function* () {
      for (const [method, gitHubMethod] of [
        ['merge', 'MERGE'],
        ['squash', 'SQUASH'],
        ['rebase', 'REBASE'],
      ] as const) {
        const { calls } = yield* runEnable({ method, expectedHeadSha: seenHead }, [actionTarget({}), enabledAnswer(gitHubMethod)])
        expect(calls[1]?.variables.mergeMethod).toBe(gitHubMethod)
      }
    }),
  )

  it.effect('answers head moved without writing when the head moved before the read', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [actionTarget({ headRefOid: newHead })])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'HeadMoved', headSha: newHead } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('answers head moved when GitHub refuses because the head moved between the read and the write', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        actionTarget({}),
        refused('enablePullRequestAutoMerge', 'UNPROCESSABLE', 'Head branch was modified. Review and try the merge again.'),
        actionTarget({ headRefOid: newHead }),
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'HeadMoved', headSha: newHead } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestActionTarget',
        'PrCockpitEnablePullRequestAutoMerge',
        'PrCockpitPullRequestActionTarget',
      ])
    }),
  )

  it.effect('blocks a merged, closed or draft pull request without writing', () =>
    Effect.gen(function* () {
      const merged = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [actionTarget({ state: 'MERGED' })])
      const closed = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [actionTarget({ state: 'CLOSED' })])
      const draft = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [actionTarget({ isDraft: true })])

      expect(merged.result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is already merged.' } })
      expect(closed.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is closed: reopen it before enabling auto-merge.' },
      })
      expect(draft.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is a draft: mark it ready for review before enabling auto-merge.' },
      })
      for (const blocked of [merged, closed, draft]) {
        expect(blocked.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
      }
    }),
  )

  it.effect('answers done for auto-merge already on with the same method, without asking GitHub', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        actionTarget({ autoMergeRequest: { mergeMethod: 'SQUASH' } }),
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('asks GitHub for the new method when auto-merge is on with another method, as T3 does', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runEnable({ method: 'rebase', expectedHeadSha: seenHead }, [
        actionTarget({ autoMergeRequest: { mergeMethod: 'MERGE' } }),
        enabledAnswer('REBASE'),
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitEnablePullRequestAutoMerge'])
      expect(calls[1]?.variables).toEqual({ pullRequestId: nodeId, mergeMethod: 'REBASE', expectedHeadOid: seenHead })
    }),
  )

  it.effect('shows GitHub’s refusal when the pull request can already be merged, and never merges it', () =>
    Effect.gen(function* () {
      const message = 'Pull request is already mergeable'
      const { result, calls } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        actionTarget({}),
        refused('enablePullRequestAutoMerge', 'UNPROCESSABLE', message),
        actionTarget({}),
      ])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message },
      })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestActionTarget',
        'PrCockpitEnablePullRequestAutoMerge',
        'PrCockpitPullRequestActionTarget',
      ])
    }),
  )

  it.effect('reports GitHub’s refusal words when the repository does not allow auto-merge or the viewer lacks write access', () =>
    Effect.gen(function* () {
      const notAllowed = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        actionTarget({}),
        refused('enablePullRequestAutoMerge', 'UNPROCESSABLE', 'Pull request auto-merge is not allowed for this repository'),
        actionTarget({}),
      ])
      const forbidden = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        actionTarget({}),
        refused('enablePullRequestAutoMerge', 'FORBIDDEN', 'ada does not have the correct permissions to execute `EnablePullRequestAutoMerge`'),
      ])

      expect(notAllowed.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Pull request auto-merge is not allowed for this repository' },
      })
      expect(forbidden.result).toEqual({
        _tag: 'Success',
        success: {
          _tag: 'NotPermitted',
          message: 'ada does not have the correct permissions to execute `EnablePullRequestAutoMerge`',
        },
      })
    }),
  )

  it.effect('fails with the maybe-happened message when GitHub’s answer is lost, after sending the mutation once', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        actionTarget({}),
        failure(502, 'GitHub request failed: graphql answered 502'),
      ])

      expect(result).toEqual({
        _tag: 'Failure',
        failure: expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          unknown: true,
          message:
            'GitHub did not confirm turning on auto-merge for octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry.',
        }),
      })
      expect(calls.filter(call => call.operationName === 'PrCockpitEnablePullRequestAutoMerge')).toHaveLength(1)
    }),
  )

  it.effect('reports an answer that neither confirms nor refuses as unreadable', () =>
    Effect.gen(function* () {
      const { result } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        actionTarget({}),
        { _tag: 'Answer', data: { enablePullRequestAutoMerge: null } },
      ])

      expect(result._tag === 'Failure' && result.failure).toEqual(
        expect.objectContaining({ _tag: 'ForgeRequestFailed', message: 'GitHub enable auto-merge answer unreadable: neither done nor refused' }),
      )
    }),
  )

  it.effect('reports a pull request GitHub does not show as not found, before any write', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runEnable({ method: 'squash', expectedHeadSha: seenHead }, [
        {
          _tag: 'Answer',
          data: { repository: null },
          errors: [{ message: "Could not resolve to a Repository with the name 'octo-org/octo-repo'.", type: 'NOT_FOUND' }],
        },
      ])

      expect(result._tag === 'Failure' && result.failure._tag).toBe('ForgePullRequestNotFound')
      expect(calls).toHaveLength(1)
    }),
  )
})

describe('disableGitHubAutoMerge', () => {
  it.effect('disables auto-merge with the pull request id', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDisable([actionTarget({ autoMergeRequest: { mergeMethod: 'SQUASH' } }), disabledAnswer])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls).toEqual([
        { operationName: 'PrCockpitPullRequestActionTarget', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } },
        { operationName: 'PrCockpitDisablePullRequestAutoMerge', variables: { pullRequestId: nodeId } },
      ])
      expect(GITHUB_DISABLE_PULL_REQUEST_AUTO_MERGE_MUTATION).toContain('disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId })')
    }),
  )

  it.effect('answers done when auto-merge is already off, without asking GitHub', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDisable([actionTarget({ autoMergeRequest: null })])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('blocks a pull request that was merged meanwhile without writing', () =>
    Effect.gen(function* () {
      for (const autoMergeRequest of [{ mergeMethod: 'SQUASH' } as const, null]) {
        const { result, calls } = yield* runDisable([actionTarget({ state: 'MERGED', autoMergeRequest })])

        expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is already merged.' } })
        expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
      }
    }),
  )

  it.effect('reports GitHub’s refusal words when GitHub forbids or refuses disabling', () =>
    Effect.gen(function* () {
      const forbidden = yield* runDisable([
        actionTarget({ autoMergeRequest: { mergeMethod: 'SQUASH' } }),
        refused('disablePullRequestAutoMerge', 'FORBIDDEN', 'Resource not accessible by integration'),
      ])
      const blocked = yield* runDisable([
        actionTarget({ autoMergeRequest: { mergeMethod: 'SQUASH' } }),
        refused('disablePullRequestAutoMerge', 'UNPROCESSABLE', 'Pull request is locked'),
      ])

      expect(forbidden.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'NotPermitted', message: 'Resource not accessible by integration' },
      })
      expect(blocked.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Pull request is locked' },
      })
    }),
  )

  it.effect('fails with the maybe-happened message when GitHub’s answer to disable is lost, after sending the mutation once', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDisable([
        actionTarget({ autoMergeRequest: { mergeMethod: 'SQUASH' } }),
        failure(502, 'GitHub request failed: graphql answered 502'),
      ])

      expect(result).toEqual({
        _tag: 'Failure',
        failure: expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          unknown: true,
          message:
            'GitHub did not confirm turning off auto-merge for octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry.',
        }),
      })
      expect(calls.filter(call => call.operationName === 'PrCockpitDisablePullRequestAutoMerge')).toHaveLength(1)
    }),
  )
})

describe('GitHubStrategy.runAction auto-merge wiring', () => {
  it.effect('runs enable-auto-merge and disable-auto-merge through the strategy', () =>
    Effect.gen(function* () {
      const enableAction = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: seenHead })
      const enable = yield* runStrategy(enableAction, [actionTarget({}), enabledAnswer('SQUASH')])
      expect(enable.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(enable.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitEnablePullRequestAutoMerge'])

      const disableAction = PullRequestAction.cases['disable-auto-merge'].make({})
      const disable = yield* runStrategy(disableAction, [actionTarget({ autoMergeRequest: { mergeMethod: 'SQUASH' } }), disabledAnswer])
      expect(disable.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(disable.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitDisablePullRequestAutoMerge'])
    }),
  )

  it.effect('marks an auto-merge answer lost through the strategy as unknown', () =>
    Effect.gen(function* () {
      const enableAction = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: seenHead })
      const lost = yield* runStrategy(enableAction, [
        actionTarget({}),
        { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 502, message: 'GitHub request failed: graphql answered 502' }) },
      ])
      expect(lost.result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ForgeRequestFailed', unknown: true } })
      expect(lost.calls.filter(call => call.operationName === 'PrCockpitEnablePullRequestAutoMerge')).toHaveLength(1)
    }),
  )
})
