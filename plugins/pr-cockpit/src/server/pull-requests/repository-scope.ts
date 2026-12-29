import { Effect, Option } from 'effect'
import type { PullRequestListProblem, RepositoryInScope } from '../../contracts/pull-request-list-contract.ts'
import { repositoryKey } from '../../domain/forge-repository.ts'
import type { ProjectRef, RepositoryRef } from '../../domain/forge-repository.ts'
import type { ForgeRegistryShape } from '../forge/forge-registry.ts'
import type { ForgeStrategy } from '../forge/forge-strategy.ts'
import type { RepositoriesShape } from '../repositories/repositories.ts'

export interface ForgeSearchScope {
  readonly strategy: ForgeStrategy
  readonly repositories: ReadonlyArray<RepositoryRef>
}

interface RepositoryScope {
  readonly repositories: ReadonlyArray<RepositoryInScope>
  readonly searches: ReadonlyArray<ForgeSearchScope>
  readonly problems: ReadonlyArray<PullRequestListProblem>
}

const SCOPE_CONCURRENCY = 8

interface MutableRepositoryInScope {
  readonly repository: RepositoryRef
  readonly projects: Array<ProjectRef>
  forkParent: RepositoryRef | null
}

export const resolveRepositoryScope = Effect.fnUntraced(function* (
  projects: ReadonlyArray<ProjectRef>,
  repositories: RepositoriesShape,
  registry: ForgeRegistryShape,
) {
  const problems: Array<PullRequestListProblem> = []
  const byKey = new Map<string, MutableRepositoryInScope>()
  const addRepository = (repository: RepositoryRef, owners: ReadonlyArray<ProjectRef>): MutableRepositoryInScope => {
    const existing = byKey.get(repositoryKey(repository)) ?? { repository, projects: [], forkParent: null }
    byKey.set(repositoryKey(repository), existing)
    existing.projects.push(...owners.filter(owner => !existing.projects.some(project => project.path === owner.path)))
    return existing
  }

  const origins = yield* Effect.forEach(projects, project => Effect.result(repositories.originOf(project.path)), { concurrency: SCOPE_CONCURRENCY })
  projects.forEach((project, index) => {
    const origin = origins[index]
    if (origin?._tag === 'Success') {
      addRepository(origin.success, [project])
    } else if (origin?._tag === 'Failure') {
      problems.push({ _tag: 'RepositoryUnreadable', project, reason: origin.failure.reason, message: origin.failure.message })
    }
  })

  const supported: Array<{ readonly scoped: MutableRepositoryInScope; readonly strategy: ForgeStrategy }> = []
  for (const scoped of byKey.values()) {
    Option.match(registry.strategyFor(scoped.repository.host), {
      onNone: () =>
        problems.push({
          _tag: 'UnsupportedHost',
          repository: scoped.repository,
          projects: scoped.projects,
          message: `No forge strategy serves ${scoped.repository.host}: its pull requests are not listed`,
        }),
      onSome: strategy => supported.push({ scoped, strategy }),
    })
  }

  const lookups = yield* Effect.forEach(supported, ({ scoped, strategy }) => Effect.result(strategy.lookUpRepository(scoped.repository)), {
    concurrency: SCOPE_CONCURRENCY,
  })
  const unseen = new Set<string>()
  supported.forEach(({ scoped }, index) => {
    const lookup = lookups[index]
    if (lookup?._tag !== 'Success') {
      return
    }
    if (lookup.success._tag === 'Visible') {
      scoped.forkParent = Option.getOrNull(lookup.success.forkParent)
    } else {
      unseen.add(repositoryKey(scoped.repository))
      problems.push({ _tag: 'RepositoryNotFound', repository: scoped.repository, projects: scoped.projects, message: lookup.success.message })
    }
  })

  const projectRepositories = [...byKey.values()]
  const withForkParents = projectRepositories.map(scoped => ({
    scoped,
    forkParent: scoped.forkParent === null ? null : addRepository(scoped.forkParent, scoped.projects),
  }))
  const ordered = [...new Set(withForkParents.flatMap(({ scoped, forkParent }) => (forkParent === null ? [scoped] : [scoped, forkParent])))]

  const searches = new Map<string, { readonly strategy: ForgeStrategy; readonly repositories: Array<RepositoryRef> }>()
  for (const scoped of ordered) {
    const strategy = registry.strategyFor(scoped.repository.host)
    if (Option.isNone(strategy) || unseen.has(repositoryKey(scoped.repository))) {
      continue
    }
    const search = searches.get(strategy.value.host) ?? { strategy: strategy.value, repositories: [] }
    searches.set(strategy.value.host, search)
    search.repositories.push(scoped.repository)
  }

  const scope: RepositoryScope = {
    repositories: ordered.map(scoped => ({ repository: scoped.repository, projects: [...scoped.projects], forkParent: scoped.forkParent })),
    searches: [...searches.values()],
    problems,
  }
  return scope
})
