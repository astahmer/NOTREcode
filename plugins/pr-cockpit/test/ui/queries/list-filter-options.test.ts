import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { prCockpitPullRequestsFilterOptions } from '../../../src/contracts/pull-request-filter-options-contract.ts'
import { PrCockpitProjectsUnavailable } from '../../../src/contracts/pull-request-list-contract.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { makePrCockpitKernel } from '../../support/ui/pr-cockpit-kernel.ts'
import { readFilterOptions } from '../../../src/ui/queries/list-filter-options.ts'

const project = { path: '/work/octo-repo', name: 'octo-repo' }

describe('readFilterOptions', () => {
  it.effect('reads the choices a search finds, with the search they answer', () =>
    Effect.gen(function* () {
      const bug = { name: 'bug', color: 'd73a4a' }
      const kernel = yield* makePrCockpitKernel({
        projects: [project],
        origins: { [project.path]: makeRepositoryRef() },
        forges: [
          makeInMemoryForgeStrategy({ viewer: 'ada', filterOptions: [{ repository: makeRepositoryRef(), labels: [bug, { name: 'docs', color: '0e8a16' }] }] }),
        ],
      })
      const args = { kind: 'labels', search: 'bu' } as const
      const found = yield* readFilterOptions(args).pipe(Effect.provide(kernel.layer))
      expect(found).toMatchObject({ args, answer: { labels: [bug], problems: [] } })
    }),
  )

  it.effect('fails with the words and the hint of the operation', () =>
    Effect.gen(function* () {
      const kernel = makeFakeKernelClient([
        answerOperation(prCockpitPullRequestsFilterOptions, () =>
          Effect.fail(new PrCockpitProjectsUnavailable({ message: 'NOTREcode projects unreadable', hint: 'Check the threads plugin.' })),
        ),
      ])
      const failure = yield* readFilterOptions({ kind: 'authors', search: '' }).pipe(Effect.provide(kernel.layer), Effect.flip)
      expect(failure).toMatchObject({ message: 'NOTREcode projects unreadable', hint: 'Check the threads plugin.' })
    }),
  )
})
