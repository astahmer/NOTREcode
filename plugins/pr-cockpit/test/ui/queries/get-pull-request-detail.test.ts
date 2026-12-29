import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestCheck, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { makeFoundChecksPage } from '../../support/ui/pull-request-detail-pages.ts'
import { makePrCockpitKernel } from '../../support/ui/pr-cockpit-kernel.ts'
import { pullRequestChecksReadAgainMillis, PullRequestChecksUnreadable, readPullRequestChecks } from '../../../src/ui/queries/get-pull-request-checks.ts'
import { PullRequestDetailUnreadable, readPullRequestDetail } from '../../../src/ui/queries/get-pull-request-detail.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })

const found = (statuses: ReadonlyArray<'pending' | 'action-required' | 'success' | 'failure'>) =>
  makeFoundChecksPage(statuses.map(status => makePullRequestCheck({ status })))

const kernelWith = (options: Partial<Parameters<typeof makeInMemoryForgeStrategy>[0]> = {}) =>
  makePrCockpitKernel({ projects: [], origins: {}, forges: [makeInMemoryForgeStrategy({ viewer: 'ada', forgeName: 'GitHub', details: [detail], ...options })] })

describe('readPullRequestDetail', () => {
  it.effect('reads one pull request through the kernel, stamped with when it arrived', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const kernel = yield* kernelWith()

      const page = yield* readPullRequestDetail(target).pipe(Effect.provide(kernel.layer))

      expect(page.receivedAtMillis).toBe(Date.UTC(2026, 11, 13, 12, 0, 0))
      expect(page.answer).toMatchObject({ _tag: 'Found', forgeName: 'GitHub', detail: { number: 7, title: 'Add the merge queue' } })
      expect(kernel.calls()).toEqual([
        { operation: 'prCockpit.pullRequests.detail', input: { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 } },
      ])
    }),
  )

  it.effect('answers the server’s not-found outcome as a value, not a failure', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({ details: [] })

      const page = yield* readPullRequestDetail(target).pipe(Effect.provide(kernel.layer))

      expect(page.answer._tag).toBe('NotFound')
    }),
  )

  it.effect('fails in the page’s words when the call itself does not go through', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readPullRequestDetail(target).pipe(Effect.provide(makeFakeKernelClient([]).layer)))

      expect(error).toEqual(
        new PullRequestDetailUnreadable({
          message:
            'Fake kernel client answers no prCockpit.pullRequests.detail — this install does not allow it; ask the owner to expose it, or ⌘K › Traces to see the refusal',
        }),
      )
    }),
  )
})

describe('readPullRequestChecks', () => {
  it.effect('reads every check on the head commit through the kernel, stamped with when it arrived', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const kernel = yield* kernelWith({ checks: [{ pullRequest: target, checks: [makePullRequestCheck({ status: 'failure' })] }] })

      const page = yield* readPullRequestChecks(target).pipe(Effect.provide(kernel.layer))

      expect(page.receivedAtMillis).toBe(Date.UTC(2026, 11, 13, 12, 0, 0))
      expect(page.answer).toMatchObject({ _tag: 'Found', checks: { rollup: 'failing', headSha: detail.headSha } })
    }),
  )

  it.effect('fails in the page’s words when the call itself does not go through', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readPullRequestChecks(target).pipe(Effect.provide(makeFakeKernelClient([]).layer)))

      expect(error).toBeInstanceOf(PullRequestChecksUnreadable)
      expect(error.message).toMatch(/^Fake kernel client answers no prCockpit\.pullRequests\.checks/u)
    }),
  )

  it('reads checks again every 45 seconds while they still move, and every 60 seconds once they have settled', () => {
    expect(pullRequestChecksReadAgainMillis(found(['success', 'pending']))).toBe(45_000)
    expect(pullRequestChecksReadAgainMillis(found(['action-required']))).toBe(45_000)
    expect(pullRequestChecksReadAgainMillis(found([]))).toBe(45_000)
    expect(pullRequestChecksReadAgainMillis(found(['success', 'failure']))).toBe(60_000)
    expect(pullRequestChecksReadAgainMillis(null)).toBe(60_000)
  })
})
