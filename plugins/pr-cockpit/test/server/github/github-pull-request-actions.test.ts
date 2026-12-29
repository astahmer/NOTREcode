import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const newHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const nodeId = 'PR_kwDOAbCdEf5xYz12'

const ready = PullRequestAction.cases.ready.make({})
const squash = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: seenHead })
const close = PullRequestAction.cases.close.make({})
const reopen = PullRequestAction.cases.reopen.make({})
const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: seenHead })

const actionTarget = (pullRequest: { readonly state?: string; readonly isDraft?: boolean; readonly headRefOid?: string } | null) =>
  ({
    _tag: 'Answer',
    data: {
      repository: {
        pullRequest:
          pullRequest === null
            ? null
            : { id: nodeId, state: pullRequest.state ?? 'OPEN', isDraft: pullRequest.isDraft ?? false, headRefOid: pullRequest.headRefOid ?? seenHead },
      },
    },
  }) satisfies GraphqlReplay

const merged = { _tag: 'Answer', data: { mergePullRequest: { pullRequest: { state: 'MERGED' } } } } satisfies GraphqlReplay
const markedReady = { _tag: 'Answer', data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } } satisfies GraphqlReplay
const closedAnswer = { _tag: 'Answer', data: { closePullRequest: { pullRequest: { state: 'CLOSED', closed: true } } } } satisfies GraphqlReplay
const reopenedAnswer = { _tag: 'Answer', data: { reopenPullRequest: { pullRequest: { state: 'OPEN' } } } } satisfies GraphqlReplay
const refused = (field: string, type: string | undefined, message: string) =>
  ({ _tag: 'Answer', data: { [field]: null }, errors: [{ message, type }] }) satisfies GraphqlReplay

const runWith = (action: PullRequestAction, answers: ReadonlyArray<GraphqlReplay>, viewer: string | GitHubAuthUnavailable = 'ada') =>
  Effect.gen(function* () {
    let next = 0
    const replaying = makeReplayingGitHubPort({
      viewer,
      answer: (_call: ReplayedGraphqlCall) => {
        const answer = answers[Math.min(next, answers.length - 1)] ?? actionTarget({})
        next += 1
        return answer
      },
    })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const settled = yield* Effect.result(strategy.runAction(target, action))

    const result = settled._tag === 'Success' ? { _tag: 'Success' as const, success: settled.success } : { _tag: 'Failure' as const, failure: settled.failure }
    return { result, calls: replaying.graphqlCalls() }
  })

describe('GitHubStrategy.runAction', () => {
  it.effect('merges with `mergePullRequest`, passing the pull request’s node id, the method and the head commit the person saw', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWith(squash, [actionTarget({}), merged])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls).toEqual([
        { operationName: 'PrCockpitPullRequestActionTarget', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } },
        { operationName: 'PrCockpitMergePullRequest', variables: { pullRequestId: nodeId, expectedHeadOid: seenHead, mergeMethod: 'SQUASH' } },
      ])
    }),
  )

  it.effect('names each merge method as GitHub does', () =>
    Effect.gen(function* () {
      for (const [method, gitHubMethod] of [
        ['merge', 'MERGE'],
        ['squash', 'SQUASH'],
        ['rebase', 'REBASE'],
      ] as const) {
        const { calls } = yield* runWith(PullRequestAction.cases.merge.make({ method, expectedHeadSha: seenHead }), [actionTarget({}), merged])
        expect(calls[1]?.variables.mergeMethod).toBe(gitHubMethod)
      }
    }),
  )

  it.effect('marks a draft ready with `markPullRequestReadyForReview`, and answers done for one already ready without asking', () =>
    Effect.gen(function* () {
      const draft = yield* runWith(ready, [actionTarget({ isDraft: true }), markedReady])
      expect(draft.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(draft.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitMarkPullRequestReady'])
      expect(draft.calls[1]?.variables).toEqual({ pullRequestId: nodeId })

      const already = yield* runWith(ready, [actionTarget({ isDraft: false })])
      expect(already.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(already.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('refuses a merge without asking when the head already moved, and answers the new head', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWith(squash, [actionTarget({ headRefOid: newHead })])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'HeadMoved', headSha: newHead } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('answers head moved when GitHub refuses the merge because the head moved between the read and the merge', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWith(squash, [
        actionTarget({}),
        refused('mergePullRequest', 'UNPROCESSABLE', 'Head branch was modified. Review and try the merge again.'),
        actionTarget({ headRefOid: newHead }),
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'HeadMoved', headSha: newHead } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestActionTarget',
        'PrCockpitMergePullRequest',
        'PrCockpitPullRequestActionTarget',
      ])
    }),
  )

  it.effect('answers done for a merge already landed at the head the person saw, so a retry after a lost answer merges nothing twice', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWith(squash, [actionTarget({ state: 'MERGED' })])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('reports a merge GitHub blocks with GitHub’s own reason, and a closed pull request as blocked without asking', () =>
    Effect.gen(function* () {
      const blocked = yield* runWith(squash, [
        actionTarget({}),
        refused('mergePullRequest', 'UNPROCESSABLE', 'At least 1 approving review is required by reviewers with write access.'),
        actionTarget({}),
      ])
      expect(blocked.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'At least 1 approving review is required by reviewers with write access.' },
      })

      const closed = yield* runWith(squash, [actionTarget({ state: 'CLOSED' })])
      expect(closed.result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is closed: reopen it before merging.' } })
      expect(closed.calls).toHaveLength(1)
    }),
  )

  it.effect('reports what GitHub forbids the viewer as not permitted', () =>
    Effect.gen(function* () {
      const merge = yield* runWith(squash, [
        actionTarget({}),
        refused('mergePullRequest', 'FORBIDDEN', 'ada does not have the correct permissions to execute `MergePullRequest`'),
        actionTarget({}),
      ])
      expect(merge.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'NotPermitted', message: 'ada does not have the correct permissions to execute `MergePullRequest`' },
      })

      const markReady = yield* runWith(ready, [
        actionTarget({ isDraft: true }),
        refused('markPullRequestReadyForReview', 'FORBIDDEN', 'Resource not accessible by integration'),
      ])
      expect(markReady.result).toEqual({ _tag: 'Success', success: { _tag: 'NotPermitted', message: 'Resource not accessible by integration' } })
    }),
  )

  it.effect('reports an untyped error on another write as a refusal with GitHub’s words', () =>
    Effect.gen(function* () {
      const blocked = yield* runWith(close, [
        actionTarget({}),
        refused('closePullRequest', undefined, 'Something went wrong while executing your query.'),
        actionTarget({}),
      ])
      expect(blocked.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Something went wrong while executing your query.' },
      })

      const readyBlocked = yield* runWith(ready, [
        actionTarget({ isDraft: true }),
        refused('markPullRequestReadyForReview', undefined, 'GitHub refused this without a type.'),
        actionTarget({ isDraft: true }),
      ])
      expect(readyBlocked.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'GitHub refused this without a type.' },
      })
    }),
  )

  it.effect('reports a pull request GitHub does not show as not found, before any mutation', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWith(squash, [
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

  it.effect('asks the viewer to sign in, and says a merge whose answer was lost may have landed', () =>
    Effect.gen(function* () {
      const signedOut = yield* runWith(squash, [
        { _tag: 'Failure', error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'No GitHub account is signed in' }) },
      ])
      expect(signedOut.result._tag === 'Failure' && signedOut.result.failure).toMatchObject({
        _tag: 'ForgeSignInRequired',
        hint: 'Run `gh auth login --hostname github.com`.',
      })

      const lost = yield* runWith(squash, [
        actionTarget({}),
        { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 502, message: 'GitHub request failed: graphql answered 502' }) },
      ])
      expect(lost.result._tag === 'Failure' && lost.result.failure).toEqual(
        expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          message:
            'GitHub did not confirm the merge of octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry.',
        }),
      )
      expect(lost.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitMergePullRequest'])

      const refusedRequest = yield* runWith(ready, [
        actionTarget({ isDraft: true }),
        { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 403, message: 'GitHub request failed: graphql answered 403: SAML enforcement' }) },
      ])
      expect(refusedRequest.result._tag === 'Failure' && refusedRequest.result.failure).toEqual(
        expect.objectContaining({ _tag: 'ForgeRequestFailed', message: 'GitHub request failed: graphql answered 403: SAML enforcement' }),
      )
    }),
  )

  it.effect('treats a 2xx answer it cannot read as an unconfirmed merge rather than a plain failure', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWith(squash, [
        actionTarget({}),
        { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 200, message: 'GitHub answer unreadable: graphql is not JSON' }) },
      ])

      expect(result._tag === 'Failure' && result.failure).toEqual(
        expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          unknown: true,
          message:
            'GitHub did not confirm the merge of octo-org/octo-repo#7, which may have happened: GitHub answer unreadable: graphql is not JSON. Read the pull request again before you retry.',
        }),
      )
      expect(calls).toHaveLength(2)
    }),
  )

  it.effect('reports an answer that neither confirms nor refuses as unreadable', () =>
    Effect.gen(function* () {
      const { result } = yield* runWith(ready, [actionTarget({ isDraft: true }), { _tag: 'Answer', data: { markPullRequestReadyForReview: null } }])

      expect(result._tag === 'Failure' && result.failure).toEqual(
        expect.objectContaining({ _tag: 'ForgeRequestFailed', message: 'GitHub mark ready answer unreadable: neither done nor refused' }),
      )
    }),
  )

  it.effect('closes an open pull request with closePullRequest on its node id, and answers done for one already closed without mutating', () =>
    Effect.gen(function* () {
      const open = yield* runWith(close, [actionTarget({}), closedAnswer])
      expect(open.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(open.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitClosePullRequest'])
      expect(open.calls[1]?.variables).toEqual({ pullRequestId: nodeId })

      const already = yield* runWith(close, [actionTarget({ state: 'CLOSED' })])
      expect(already.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(already.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])

      const merged = yield* runWith(close, [actionTarget({ state: 'MERGED' })])
      expect(merged.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is already merged.' },
      })
      expect(merged.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('maps close refusals as forbidden to not permitted and other refusals to blocked with GitHub’s reason', () =>
    Effect.gen(function* () {
      const forbidden = yield* runWith(close, [
        actionTarget({}),
        refused('closePullRequest', 'FORBIDDEN', 'Resource not accessible by integration'),
        actionTarget({}),
      ])
      expect(forbidden.result).toEqual({ _tag: 'Success', success: { _tag: 'NotPermitted', message: 'Resource not accessible by integration' } })
      const blocked = yield* runWith(close, [actionTarget({}), refused('closePullRequest', 'UNPROCESSABLE', 'Pull request is locked'), actionTarget({})])
      expect(blocked.result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'Pull request is locked' } })
    }),
  )

  it.effect('reopens a closed pull request with reopenPullRequest, answers done when already open, and shows GitHub’s reason when refused', () =>
    Effect.gen(function* () {
      const closed = yield* runWith(reopen, [actionTarget({ state: 'CLOSED' }), reopenedAnswer])
      expect(closed.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(closed.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitReopenPullRequest'])
      expect(closed.calls[1]?.variables).toEqual({ pullRequestId: nodeId })

      const open = yield* runWith(reopen, [actionTarget({ state: 'OPEN' })])
      expect(open.result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(open.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])

      const merged = yield* runWith(reopen, [actionTarget({ state: 'MERGED' })])
      expect(merged.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'octo-org/octo-repo#7 is already merged.' },
      })
      expect(merged.calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])

      const refusedReopen = yield* runWith(reopen, [
        actionTarget({ state: 'CLOSED' }),
        refused('reopenPullRequest', 'UNPROCESSABLE', 'The branch was deleted after the pull request was closed.'),
        actionTarget({ state: 'CLOSED' }),
      ])
      expect(refusedReopen.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'The branch was deleted after the pull request was closed.' },
      })
    }),
  )

  it.effect('deletes the source branch through the branch deletion module', () =>
    Effect.gen(function* () {
      const headRepositoryId = 'REPO_head'
      const branchToDelete = {
        _tag: 'Answer',
        data: {
          repository: {
            pullRequest: {
              state: 'MERGED',
              headRefName: 'feat/delete',
              baseRefName: 'main',
              headRefOid: seenHead,
              headRepository: { id: headRepositoryId, nameWithOwner: 'octo-org/octo-repo', viewerPermission: 'WRITE' },
            },
          },
        },
      } satisfies GraphqlReplay
      const sourceBranch = {
        _tag: 'Answer',
        data: {
          node: {
            __typename: 'Repository',
            defaultBranchRef: { name: 'main' },
            ref: {
              target: { oid: seenHead },
              refUpdateRule: { allowsDeletions: true },
              associatedPullRequests: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
            headUses: { pageInfo: { hasNextPage: false }, nodes: [] },
            baseUses: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      } satisfies GraphqlReplay
      const branchDeleted = { _tag: 'Answer', data: { updateRefs: { clientMutationId: null } } } satisfies GraphqlReplay

      const { result, calls } = yield* runWith(deleteBranch, [branchToDelete, sourceBranch, branchDeleted])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitDeletePullRequestBranch',
      ])
      expect(calls[2]?.variables).toEqual({
        input: {
          repositoryId: headRepositoryId,
          refUpdates: [
            {
              name: 'refs/heads/feat/delete',
              beforeOid: seenHead,
              afterOid: '0000000000000000000000000000000000000000',
            },
          ],
        },
      })
    }),
  )

  it.effect('reports a lost close answer as maybe-happened and sends the mutation once', () =>
    Effect.gen(function* () {
      const lost = yield* runWith(close, [
        actionTarget({}),
        { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 502, message: 'GitHub request failed: graphql answered 502' }) },
        closedAnswer,
      ])
      expect(lost.result._tag).toBe('Failure')
      expect(lost.result._tag === 'Failure' && lost.result.failure).toEqual(
        expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          message:
            'GitHub did not confirm closing octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry.',
        }),
      )
      expect(lost.calls.filter(call => call.operationName === 'PrCockpitClosePullRequest')).toHaveLength(1)
    }),
  )
})
