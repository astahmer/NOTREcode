import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import type { PullRequestFilterOptionsInput } from '../../../src/contracts/pull-request-filter-options-contract.ts'
import type { PullRequestListInput } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { ForgeRateLimits, makeForgeRateLimits } from '../../../src/server/forge/forge-rate-limits.ts'
import { ForgeRegistry, makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import { ProjectDirectory } from '../../../src/server/projects/project-directory.ts'
import { Repositories, RepositoryUnreadable } from '../../../src/server/repositories/repositories.ts'
import { makePullRequestFilterChoices } from '../../../src/server/pull-requests/pull-request-filter-choices.ts'
import { makePullRequestList } from '../../../src/server/pull-requests/pull-request-list.ts'
import { makeRefetchSignals, RefetchSignals } from '../../../src/server/pull-requests/refetch-signals.ts'

const octoRepo = makeRepositoryRef()
const toolsRepo = makeRepositoryRef({ name: 'octo-tools' })
const enterpriseHost = ForgeHost.make('ghe.example')
const enterpriseRepo = makeRepositoryRef({ host: 'ghe.example' })
const origins = new Map([
  ['/work/octo-repo', octoRepo],
  ['/work/octo-tools', toolsRepo],
  ['/work/enterprise', enterpriseRepo],
])
const bug = { name: 'bug', color: 'd73a4a' }
const docs = { name: 'docs', color: '0e8a16' }

const makeHarness = (forges: ReadonlyArray<InMemoryForgeStrategy>, projectPaths: ReadonlyArray<string> = ['/work/octo-repo', '/work/octo-tools']) =>
  Effect.gen(function* () {
    const repositories = Repositories.of({
      originOf: projectPath => {
        const origin = origins.get(projectPath)
        return origin === undefined
          ? Effect.fail(new RepositoryUnreadable({ projectPath, reason: 'not-a-repository', message: `Not a git repository: ${projectPath}` }))
          : Effect.succeed(origin)
      },
    })
    const registry = makeForgeRegistry(forges.map(forge => forge.strategy))
    const rateLimits = yield* makeForgeRateLimits
    const service = yield* makePullRequestFilterChoices.pipe(
      Effect.provideService(Repositories, repositories),
      Effect.provideService(ForgeRegistry, registry),
      Effect.provideService(ForgeRateLimits, rateLimits),
    )
    const listService = yield* makePullRequestList.pipe(
      Effect.provideService(Repositories, repositories),
      Effect.provideService(ForgeRegistry, registry),
      Effect.provideService(RefetchSignals, yield* makeRefetchSignals),
      Effect.provideService(ForgeRateLimits, rateLimits),
    )

    const directory = ProjectDirectory.of({
      listProjects: Effect.succeed({
        projects: projectPaths.map(path => ({ path, name: path })),
        workingFolders: [{ path: '/threads/thread-tools', project: '/work/octo-tools' }],
      }),
    })
    return {
      options: (input: PullRequestFilterOptionsInput) => service.options(input).pipe(Effect.provideService(ProjectDirectory, directory)),
      list: (input: PullRequestListInput = {}) => listService.list(input).pipe(Effect.provideService(ProjectDirectory, directory)),
    }
  })

const offering = () =>
  makeInMemoryForgeStrategy({
    viewer: 'ada',
    filterOptions: [
      { repository: octoRepo, labels: [docs, bug], authors: [{ login: 'grace', avatarUrl: '' }] },
      { repository: toolsRepo, labels: [bug] },
    ],
  })

describe('PullRequestFilterChoices.options', () => {
  it.effect("offers the labels or the people of every project's repository, or of the projects asked for", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([offering()])
      expect(yield* harness.options({ kind: 'labels' })).toEqual({ authors: [], labels: [bug, docs], truncated: false, problems: [] })
      expect((yield* harness.options({ kind: 'authors' })).authors).toEqual([{ login: 'grace', avatarUrl: '' }])
      expect((yield* harness.options({ kind: 'labels', projects: ['/work/octo-tools'] })).labels).toEqual([bug])
      const both = { kind: 'labels', projects: ['/work/octo-tools', '/work/octo-repo'] } as const
      expect((yield* harness.options(both)).labels).toEqual([bug, docs])
      expect((yield* harness.options({ kind: 'labels', projects: ['/threads/thread-tools'] })).labels).toEqual([bug])
      expect((yield* harness.options({ ...both, projects: ['/work/gone', '/work/octo-tools'] })).labels).toEqual([bug])
      expect((yield* harness.options({ ...both, projects: ['/work/gone'] })).labels).toEqual([])
    }),
  )

  it.effect('shares the answer between the same projects in another order', () =>
    Effect.gen(function* () {
      const forge = offering()
      const harness = yield* makeHarness([forge])
      yield* harness.options({ kind: 'labels', projects: ['/work/octo-repo', '/work/octo-tools'] })
      yield* harness.options({ kind: 'labels', projects: ['/work/octo-tools', '/work/octo-repo', '/work/octo-tools'] })
      expect(forge.filterOptionReads()).toHaveLength(1)
    }),
  )

  it.effect('shares the answer to one search for a minute', () =>
    Effect.gen(function* () {
      const forge = offering()
      const harness = yield* makeHarness([forge])
      yield* harness.options({ kind: 'labels', search: 'bu' })
      yield* harness.options({ kind: 'labels', search: ' BU ' })
      expect(forge.filterOptionReads()).toHaveLength(1)
      yield* TestClock.adjust('61 seconds')
      yield* harness.options({ kind: 'labels', search: 'bu' })
      expect(forge.filterOptionReads()).toHaveLength(2)
    }),
  )

  it.effect('offers what one forge knows and says which other needs a sign-in, and asks again next time', () =>
    Effect.gen(function* () {
      const signedOut = makeInMemoryForgeStrategy({
        host: 'ghe.example',
        forgeName: 'GitHub Enterprise',
        viewer: new ForgeSignInRequired({ host: enterpriseHost, reason: 'signed-out', message: 'Nobody is signed in.', hint: 'Sign in.' }),
      })
      const harness = yield* makeHarness([offering(), signedOut], ['/work/octo-repo', '/work/enterprise'])
      const answer = yield* harness.options({ kind: 'labels' })
      expect(answer.labels).toEqual([bug, docs])
      expect(answer.problems).toEqual([
        {
          _tag: 'SignInRequired',
          host: 'ghe.example',
          forgeName: 'GitHub Enterprise',
          reason: 'signed-out',
          message: 'Nobody is signed in.',
          hint: 'Sign in.',
        },
      ])
      yield* harness.options({ kind: 'labels' })
      expect(signedOut.filterOptionReads()).toHaveLength(2)
    }),
  )

  it.effect('says that a forge failed, in its words', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        failFilterOptions: () => new ForgeRequestFailed({ host: ForgeHost.make('github.com'), message: 'API rate limit exceeded' }),
      })
      const harness = yield* makeHarness([forge])
      expect(yield* harness.options({ kind: 'authors' })).toMatchObject({
        authors: [],
        problems: [{ _tag: 'ForgeRequestFailed', message: 'API rate limit exceeded' }],
      })
    }),
  )

  it.effect('leaves out the repository problems of the projects, which the pull request list reports', () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([offering()], ['/work/octo-repo', '/work/gone', '/work/enterprise'])

      expect(yield* harness.options({ kind: 'labels' })).toEqual({ authors: [], labels: [bug, docs], truncated: false, problems: [] })

      const listed = yield* harness.list()
      expect(listed).toMatchObject({
        _tag: 'Listed',
        problems: [
          { _tag: 'RepositoryUnreadable', project: { path: '/work/gone' } },
          { _tag: 'UnsupportedHost', repository: enterpriseRepo, projects: [{ path: '/work/enterprise' }] },
        ],
      })
    }),
  )
})
