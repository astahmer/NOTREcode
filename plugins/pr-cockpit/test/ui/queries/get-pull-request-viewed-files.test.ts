import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { prCockpitPullRequestsViewedFiles } from '../../../src/contracts/pull-request-viewed-files-contract.ts'
import { FIXTURE_HEAD_SHA, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { readPullRequestViewedFiles } from '../../../src/ui/queries/get-pull-request-viewed-files.ts'

const target = makePullRequestTarget(7)
const fetchedAt = DateTime.makeUnsafe(PAGE_RECEIVED_AT)

describe('readPullRequestViewedFiles', () => {
  it.effect('sends afterWrite in the operation input so only reads with the same settled-write count share it', () =>
    Effect.gen(function* () {
      const kernel = makeFakeKernelClient([
        answerOperation(prCockpitPullRequestsViewedFiles, () =>
          Effect.succeed({ _tag: 'Found' as const, viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false }, fetchedAt }),
        ),
      ])
      yield* readPullRequestViewedFiles(target, 1).pipe(Effect.provide(kernel.layer))
      yield* readPullRequestViewedFiles(target, 1).pipe(Effect.provide(kernel.layer))
      yield* readPullRequestViewedFiles(target, 2).pipe(Effect.provide(kernel.layer))
      expect(kernel.calls().map(call => call.input)).toEqual([
        { ...target, afterWrite: 1 },
        { ...target, afterWrite: 1 },
        { ...target, afterWrite: 2 },
      ])
    }),
  )
})
