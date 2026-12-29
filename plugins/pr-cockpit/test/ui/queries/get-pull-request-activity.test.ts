import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { prCockpitPullRequestsActivity } from '../../../src/contracts/pull-request-activity-contract.ts'
import { makePullRequestActivity, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { PullRequestActivityUnreadable, readPullRequestActivity } from '../../../src/ui/queries/get-pull-request-activity.ts'

const target = makePullRequestTarget(7)

const kernelAnsweringActivity = () =>
  makeFakeKernelClient([
    answerOperation(prCockpitPullRequestsActivity, () =>
      Effect.succeed({
        _tag: 'Found' as const,
        activity: makePullRequestActivity(),
        fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
      }),
    ),
  ])

describe('readPullRequestActivity', () => {
  it.effect('reads without depth to keep the pull request’s today request, and sends depth when asked', () =>
    Effect.gen(function* () {
      const kernel = kernelAnsweringActivity()

      yield* readPullRequestActivity(target).pipe(Effect.provide(kernel.layer))
      yield* readPullRequestActivity({ ...target, depth: 3 }).pipe(Effect.provide(kernel.layer))
      yield* readPullRequestActivity({ ...target, depth: 2 }).pipe(Effect.provide(kernel.layer))

      expect(kernel.calls()).toEqual([
        { operation: 'prCockpit.pullRequests.activity', input: { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 } },
        { operation: 'prCockpit.pullRequests.activity', input: { host: 'github.com', repository: 'octo-org/octo-repo', number: 7, depth: 3 } },
        { operation: 'prCockpit.pullRequests.activity', input: { host: 'github.com', repository: 'octo-org/octo-repo', number: 7, depth: 2 } },
      ])
    }),
  )

  it.effect('fails in the page’s words when the call does not go through', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readPullRequestActivity(target).pipe(Effect.provide(makeFakeKernelClient([]).layer)))

      expect(error).toBeInstanceOf(PullRequestActivityUnreadable)
      expect(error.message).toMatch(/^Fake kernel client answers no prCockpit\.pullRequests\.activity/u)
    }),
  )
})
